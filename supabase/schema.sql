-- Reading study: database, permissions and functions for Supabase.
--
-- Run once in the Supabase dashboard: SQL Editor > New query > paste > Run.
-- Safe to re-run: tables are created only if missing, functions and policies
-- are replaced.
--
-- Security model
--   * Every table has row-level security (RLS). The public "anon" key in the
--     website can only call three functions (check a study code, find the
--     sign-in address for a login ID, read the questionnaire options).
--   * A participant can read their own profile, sessions, events and marks,
--     insert their own events and marks, and nothing else. They never see the
--     condition (A/B) of a paper or the researcher's notes and codes (only how
--     they are asked to read each paper: as its author or as a reviewer).
--   * Admins (rows in public.admins) can read and change everything.
--   * Papers live in a private storage bucket; a participant can download only
--     the papers assigned to them.

create extension if not exists pgcrypto with schema extensions;

-- ------------------------------------------------------------------ tables

create table if not exists public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);

create table if not exists public.study_settings (
  key text primary key,
  value text not null default ''
);
insert into public.study_settings (key, value) values ('enroll_code', '') on conflict do nothing;

create table if not exists public.participants (
  user_id uuid primary key references auth.users(id) on delete cascade deferrable initially deferred,
  code text not null unique,
  name text,
  gender text,
  gender_other text,
  role text,
  role_other text,
  reading_freq text,
  paper_kinds jsonb not null default '[]',
  order_group text,
  phase text not null default 'reading' check (phase in ('reading', 'annotation', 'done')),
  alarm boolean not null default true,
  registered_at timestamptz not null default now()
);

create table if not exists public.participant_notes (
  participant_id uuid primary key references public.participants(user_id) on delete cascade,
  notes text not null default ''
);

create table if not exists public.papers (
  id text primary key check (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$'),
  title text not null,
  source text not null,
  source_ref text,
  n_blocks int not null,
  missing_assets jsonb not null default '[]',
  created_at timestamptz not null default now()
);

create table if not exists public.section_categories (
  paper_id text not null references public.papers(id) on delete cascade,
  section_id text not null,
  category text not null,
  primary key (paper_id, section_id)
);

create table if not exists public.assignments (
  id bigint generated always as identity primary key,
  participant_id uuid not null references public.participants(user_id) on delete cascade,
  paper_id text not null references public.papers(id) on delete cascade,
  condition text not null check (condition in ('A', 'B')),
  position int not null default 0,
  status text not null default 'not_started' check (status in ('not_started', 'reading', 'finished')),
  familiarity_paper int check (familiarity_paper between 1 and 5),
  familiarity_topic int check (familiarity_topic between 1 and 5),
  last_block text,
  last_index int,
  started_at timestamptz,
  finished_at timestamptz,
  unique (participant_id, paper_id)
);

create table if not exists public.reading_sessions (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.participants(user_id) on delete cascade,
  paper_id text not null references public.papers(id) on delete cascade,
  phase text not null,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text,
  client jsonb not null default '{}'
);

create table if not exists public.events (
  id bigint generated always as identity primary key,
  participant_id uuid not null default auth.uid() references public.participants(user_id) on delete cascade,
  paper_id text,
  session_id uuid not null references public.reading_sessions(id) on delete cascade,
  seq int not null,
  t_client double precision not null,
  t_server timestamptz not null default now(),
  type text not null check (type in (
    'session_start', 'session_end', 'focus', 'scroll', 'zoom', 'pan', 'figure_open', 'figure_close',
    'ref_click', 'outline_open', 'outline_close', 'search_open', 'search_query', 'search_close',
    'visibility', 'window', 'idle_start', 'idle_end', 'heartbeat', 'selection', 'copy', 'resize',
    'annotation_create', 'annotation_update', 'annotation_delete', 'annotate_mode', 'familiarity',
    'paper_finish', 'link_out', 'help', 'error', 'page')),
  block_id text check (char_length(block_id) <= 40),
  phase text,
  data jsonb not null default '{}' check (octet_length(data::text) < 8000),
  unique (session_id, seq)
);
create index if not exists events_pp on public.events (participant_id, paper_id, t_client);
-- Page reader (3 Dec 2026): page turns are events of type 'page'; the
-- assignment keeps the last page for resuming.
alter table public.events drop constraint if exists events_type_check;
alter table public.events add constraint events_type_check check (type in (
    'session_start', 'session_end', 'focus', 'scroll', 'zoom', 'pan', 'figure_open', 'figure_close',
    'ref_click', 'outline_open', 'outline_close', 'search_open', 'search_query', 'search_close',
    'visibility', 'window', 'idle_start', 'idle_end', 'heartbeat', 'selection', 'copy', 'resize',
    'annotation_create', 'annotation_update', 'annotation_delete', 'annotate_mode', 'familiarity',
    'paper_finish', 'link_out', 'help', 'error', 'page'));
alter table public.assignments add column if not exists last_page int;
alter table public.assignments add column if not exists n_pages int;

create table if not exists public.labels (
  id bigint generated always as identity primary key,
  name text not null unique,
  description text not null default '',
  color text not null default '#777777',
  scope text not null default 'any' check (scope in ('text', 'figure', 'any')),
  sort int not null default 0,
  active boolean not null default true
);
insert into public.labels (name, description, color, scope, sort)
select * from (values
  ('Difficult to follow', 'A passage or section that was hard to follow.', '#d1495b', 'text', 0),
  ('Hard to locate in figure', 'Could not find the visual element the text was describing.', '#edae49', 'any', 1),
  ('Hard to interpret visual', 'A figure, table or part of one that was hard to make sense of.', '#00798c', 'figure', 2),
  ('Revisited repeatedly', 'Went back to this figure or table several times to understand an explanation.', '#6a4c93', 'any', 3),
  ('Terminology unclear', 'A name or symbol that was unclear or used differently in text and figure.', '#2e7d32', 'any', 4)
) as v(name, description, color, scope, sort)
where not exists (select 1 from public.labels);

create table if not exists public.annotations (
  id bigint generated always as identity primary key,
  participant_id uuid not null default auth.uid() references public.participants(user_id) on delete cascade,
  paper_id text not null references public.papers(id) on delete cascade,
  block_id text not null,
  kind text not null check (kind in ('text', 'block', 'region')),
  start_offset int,
  end_offset int,
  quote text check (char_length(quote) <= 4000),
  region jsonb,
  label_id bigint references public.labels(id),
  custom_label text check (char_length(custom_label) <= 120),
  note text not null default '' check (char_length(note) <= 4000),
  phase text,
  session_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (label_id is not null or coalesce(btrim(custom_label), '') <> ''),
  check (kind <> 'text' or (start_offset >= 0 and end_offset > start_offset)),
  check (kind <> 'region' or (region ? 'x' and region ? 'y' and region ? 'w' and region ? 'h'))
);
create index if not exists annotations_pp on public.annotations (participant_id, paper_id);

create table if not exists public.annotation_codes (
  annotation_id bigint primary key references public.annotations(id) on delete cascade,
  codes jsonb not null default '[]',
  note text not null default ''
);

create table if not exists public.agent_notes (
  id bigint generated always as identity primary key,
  participant_id uuid references public.participants(user_id) on delete cascade,
  paper_id text,
  created_at timestamptz not null default now(),
  model text not null,
  status text not null,
  problems jsonb not null default '[]',
  note jsonb
);

-- ------------------------------------------------------------------ helpers

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

create or replace function public.can_read_paper(pid text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from public.assignments where participant_id = auth.uid() and paper_id = pid);
$$;

-- ------------------------------------------------------------------ registration
-- The questionnaire page signs up with a random address and the answers in the
-- sign-up metadata. This trigger checks the study code and the answers, gives
-- the next login ID (P01, P02, ...), stores the profile, and strips everything
-- but the role and the code from auth.users. A wrong code aborts the sign-up.

create or replace function public.questionnaire() returns jsonb
language sql immutable as $$
  select jsonb_build_object(
    'gender', jsonb_build_array('Male', 'Female', 'Other'),
    'role', jsonb_build_array('Undergraduate', 'Master''s', 'PhD scholar', 'Professor', 'Industry Professional', 'Other'),
    'reading_freq', jsonb_build_array('Several times a week', 'Once a week', 'Occasionally'),
    'paper_kinds', jsonb_build_array(
      'Methodology papers: Papers proposing new methods, algorithms, or approaches.',
      'Architecture / Pipeline Design: Papers introducing or improving model architectures, frameworks, or systems',
      'Experimental / Evaluation-focused: Papers primarily focused on empirical evaluations and benchmarking.',
      'Theoretical: Papers focused on mathematical formulations, proofs, or theoretical analysis.',
      'Survey / Review: Papers reviewing existing research',
      'Application-focused: Papers applying existing methods to specific domains or real-world problems.'));
$$;

-- check_enroll_code, registration_open and study_before_signup are redefined
-- further down (section "invites and screenshots") to accept invite codes.
create or replace function public.check_enroll_code(code text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.study_settings where key = 'enroll_code' and value <> '' and value = code);
$$;

create or replace function public.registration_open() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.study_settings where key = 'enroll_code' and value <> '');
$$;

create or replace function public.login_email(login_id text) returns text
language sql stable security definer set search_path = public as $$
  select u.email::text from public.participants p join auth.users u on u.id = p.user_id
  where upper(p.code) = upper(btrim(login_id));
$$;

create or replace function public.study_before_signup() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  m jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  q jsonb := public.questionnaire();
  n int;
  new_code text;
  kinds jsonb;
begin
  if m->>'study_role' is distinct from 'participant' then
    return new;
  end if;
  if not public.check_enroll_code(m->>'enroll_code') then
    raise exception 'STUDY: wrong study code';
  end if;
  if coalesce(btrim(m->>'name'), '') = '' then raise exception 'STUDY: name missing'; end if;
  if not (q->'gender') ? (m->>'gender') then raise exception 'STUDY: gender missing'; end if;
  if not (q->'role') ? (m->>'role') then raise exception 'STUDY: role missing'; end if;
  if not (q->'reading_freq') ? (m->>'reading_freq') then raise exception 'STUDY: reading frequency missing'; end if;
  if m->>'gender' = 'Other' and coalesce(btrim(m->>'gender_other'), '') = '' then raise exception 'STUDY: gender missing'; end if;
  if m->>'role' = 'Other' and coalesce(btrim(m->>'role_other'), '') = '' then raise exception 'STUDY: role missing'; end if;
  select coalesce(jsonb_agg(k), '[]'::jsonb) into kinds
    from jsonb_array_elements_text(coalesce(m->'paper_kinds', '[]'::jsonb)) k where (q->'paper_kinds') ? k;
  if jsonb_array_length(kinds) = 0 then raise exception 'STUDY: paper kinds missing'; end if;

  perform pg_advisory_xact_lock(724150);
  select coalesce(max(substring(code from 2)::int), 0) + 1 into n from public.participants where code ~ '^P[0-9]+$';
  new_code := 'P' || lpad(n::text, 2, '0');
  insert into public.participants (user_id, code, name, gender, gender_other, role, role_other, reading_freq,
                                   paper_kinds, order_group)
  values (new.id, new_code, left(btrim(m->>'name'), 200), m->>'gender', left(m->>'gender_other', 200), m->>'role',
          left(m->>'role_other', 200), m->>'reading_freq', kinds,
          case when (select count(*) from public.participants) % 2 = 0 then 'AB' else 'BA' end);
  new.raw_user_meta_data := jsonb_build_object('study_role', 'participant', 'code', new_code);
  return new;
end $$;

drop trigger if exists study_before_signup on auth.users;
create trigger study_before_signup before insert on auth.users
  for each row execute function public.study_before_signup();

-- ------------------------------------------------------------------ participant functions

drop function if exists public.my_papers();
create function public.my_papers()
returns table (paper_id text, title text, n_blocks int, ord int, status text, familiarity_paper int,
               familiarity_topic int, last_block text, last_index int, last_page int, n_pages int)
language sql stable security definer set search_path = public as $$
  select a.paper_id, p.title, p.n_blocks, a.position, a.status, a.familiarity_paper, a.familiarity_topic,
         a.last_block, a.last_index, a.last_page, a.n_pages
  from public.assignments a join public.papers p on p.id = a.paper_id
  where a.participant_id = auth.uid()
  order by a.position, a.id;
$$;

create or replace function public.set_familiarity(pid text, paper_level int, topic_level int) returns void
language plpgsql security definer set search_path = public as $$
begin
  if paper_level not between 1 and 5 or topic_level not between 1 and 5 then
    raise exception 'STUDY: familiarity must be 1-5';
  end if;
  update public.assignments set familiarity_paper = paper_level, familiarity_topic = topic_level
  where participant_id = auth.uid() and paper_id = pid;
  if not found then raise exception 'STUDY: paper not assigned'; end if;
end $$;

create or replace function public.finish_paper(pid text) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.assignments set status = 'finished', finished_at = now()
  where participant_id = auth.uid() and paper_id = pid;
  if not found then raise exception 'STUDY: paper not assigned'; end if;
end $$;

create or replace function public.start_session(pid text, client jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  ph text;
  sid uuid;
begin
  select phase into ph from public.participants where user_id = auth.uid();
  if ph is null then raise exception 'STUDY: not a participant'; end if;
  if not exists (select 1 from public.assignments where participant_id = auth.uid() and paper_id = pid) then
    raise exception 'STUDY: paper not assigned';
  end if;
  insert into public.reading_sessions (participant_id, paper_id, phase, client)
  values (auth.uid(), pid, ph, coalesce(client, '{}'::jsonb)) returning id into sid;
  update public.assignments set status = 'reading', started_at = now()
  where participant_id = auth.uid() and paper_id = pid and status = 'not_started';
  return jsonb_build_object('session_id', sid, 'phase', ph);
end $$;

-- Every event takes its paper and phase from its session (never from the
-- browser); a page (or, from the old reader, focus) event also records the
-- reader's position for resuming.
create or replace function public.events_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then
    raise exception 'STUDY: unknown session';
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.t_server := now();
  if new.type = 'page' and (new.data->>'page') ~ '^[0-9]+$' then
    update public.assignments set last_block = coalesce(new.block_id, last_block),
      last_page = (new.data->>'page')::int,
      n_pages = case when (new.data->>'n_pages') ~ '^[0-9]+$' then (new.data->>'n_pages')::int else n_pages end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'focus' and new.block_id is not null then
    update public.assignments set last_block = new.block_id,
      last_index = case when (new.data->>'index') ~ '^[0-9]+$' then (new.data->>'index')::int else last_index end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'session_end' then
    update public.reading_sessions set ended_at = now(), end_reason = left(new.data->>'reason', 60)
    where id = new.session_id;
  end if;
  return new;
end $$;

drop trigger if exists events_before_insert on public.events;
create trigger events_before_insert before insert on public.events
  for each row execute function public.events_before_insert();

create or replace function public.annotations_before_write() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.assignments where participant_id = new.participant_id and paper_id = new.paper_id) then
      raise exception 'STUDY: paper not assigned';
    end if;
    select phase into new.phase from public.participants where user_id = new.participant_id;
    new.created_at := now();
  else
    -- participants may change only the label, their words, the note, or delete
    new.participant_id := old.participant_id; new.paper_id := old.paper_id; new.block_id := old.block_id;
    new.kind := old.kind; new.start_offset := old.start_offset; new.end_offset := old.end_offset;
    new.quote := old.quote; new.region := old.region; new.phase := old.phase; new.created_at := old.created_at;
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists annotations_before_write on public.annotations;
create trigger annotations_before_write before insert or update on public.annotations
  for each row execute function public.annotations_before_write();

-- ------------------------------------------------------------------ admin functions

create or replace function public.admin_reset_password(pid uuid, new_password text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'STUDY: admins only'; end if;
  if char_length(new_password) < 8 then raise exception 'STUDY: password too short'; end if;
  if not exists (select 1 from public.participants where user_id = pid) then raise exception 'STUDY: not a participant'; end if;
  update auth.users set encrypted_password = extensions.crypt(new_password, extensions.gen_salt('bf')), updated_at = now()
  where id = pid;
end $$;

create or replace function public.admin_delete_participant(pid uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'STUDY: admins only'; end if;
  if not exists (select 1 from public.participants where user_id = pid) then raise exception 'STUDY: not a participant'; end if;
  delete from auth.users where id = pid;
end $$;

create or replace function public.admin_counterbalance() returns void
language plpgsql security definer set search_path = public as $$
declare
  p record;
  a record;
  i int := 0;
  pos int;
  grp text;
begin
  if not public.is_admin() then raise exception 'STUDY: admins only'; end if;
  for p in select user_id from public.participants order by code loop
    grp := case when i % 2 = 0 then 'AB' else 'BA' end;
    update public.participants set order_group = grp where user_id = p.user_id;
    pos := 0;
    for a in select id from public.assignments where participant_id = p.user_id
             order by strpos(grp, condition), id loop
      update public.assignments set position = pos where id = a.id;
      pos := pos + 1;
    end loop;
    i := i + 1;
  end loop;
end $$;

-- ------------------------------------------------------------------ row-level security

do $$
declare t text;
begin
  foreach t in array array['admins', 'study_settings', 'participants', 'participant_notes', 'papers', 'section_categories',
                           'assignments', 'reading_sessions', 'events', 'labels', 'annotations', 'annotation_codes',
                           'agent_notes'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists admin_all on public.%I', t);
    execute format('create policy admin_all on public.%I for all to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
end $$;

drop policy if exists own_admin_row on public.admins;
create policy own_admin_row on public.admins for select to authenticated using (user_id = auth.uid());

drop policy if exists own_profile on public.participants;
create policy own_profile on public.participants for select to authenticated using (user_id = auth.uid());

drop policy if exists assigned_papers on public.papers;
create policy assigned_papers on public.papers for select to authenticated using (public.can_read_paper(id));

drop policy if exists own_sessions on public.reading_sessions;
create policy own_sessions on public.reading_sessions for select to authenticated using (participant_id = auth.uid());

drop policy if exists own_events_read on public.events;
create policy own_events_read on public.events for select to authenticated using (participant_id = auth.uid());
drop policy if exists own_events_write on public.events;
create policy own_events_write on public.events for insert to authenticated with check (participant_id = auth.uid());

drop policy if exists read_labels on public.labels;
create policy read_labels on public.labels for select to authenticated using (true);

drop policy if exists own_marks_read on public.annotations;
create policy own_marks_read on public.annotations for select to authenticated using (participant_id = auth.uid());
drop policy if exists own_marks_insert on public.annotations;
create policy own_marks_insert on public.annotations for insert to authenticated with check (participant_id = auth.uid());
drop policy if exists own_marks_update on public.annotations;
create policy own_marks_update on public.annotations for update to authenticated
  using (participant_id = auth.uid()) with check (participant_id = auth.uid());

revoke all on function public.admin_reset_password(uuid, text), public.admin_delete_participant(uuid),
  public.admin_counterbalance(), public.my_papers(), public.set_familiarity(text, int, int),
  public.finish_paper(text), public.start_session(text, jsonb) from public, anon;
grant execute on function public.admin_reset_password(uuid, text), public.admin_delete_participant(uuid),
  public.admin_counterbalance(), public.my_papers(), public.set_familiarity(text, int, int),
  public.finish_paper(text), public.start_session(text, jsonb) to authenticated;
grant execute on function public.check_enroll_code(text), public.registration_open(), public.login_email(text),
  public.questionnaire() to anon, authenticated;
revoke all on function public.study_before_signup(), public.events_before_insert(),
  public.annotations_before_write() from public, anon, authenticated;

-- ------------------------------------------------------------------ storage (private bucket for papers)

insert into storage.buckets (id, name, public) values ('papers', 'papers', false) on conflict (id) do nothing;

drop policy if exists papers_read on storage.objects;
create policy papers_read on storage.objects for select to authenticated
  using (bucket_id = 'papers' and public.can_read_paper((storage.foldername(name))[1]));
drop policy if exists papers_admin_insert on storage.objects;
create policy papers_admin_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'papers' and public.is_admin());
drop policy if exists papers_admin_update on storage.objects;
create policy papers_admin_update on storage.objects for update to authenticated
  using (bucket_id = 'papers' and public.is_admin()) with check (bucket_id = 'papers' and public.is_admin());
drop policy if exists papers_admin_delete on storage.objects;
create policy papers_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = 'papers' and public.is_admin());

-- ------------------------------------------------------------------ realtime (live dashboard, phase changes)

do $$
declare t text;
begin
  foreach t in array array['events', 'participants', 'annotations', 'assignments'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                   and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- ------------------------------------------------------------------ sign-ins (added 2 Dec 2026)
-- When a participant signs in, opens their paper list or signs out, so the
-- dashboard can show who is online before they open a paper.

create table if not exists public.visits (
  id bigint generated always as identity primary key,
  participant_id uuid not null default auth.uid() references public.participants(user_id) on delete cascade,
  kind text not null check (kind in ('sign_in', 'open_home', 'sign_out')),
  at timestamptz not null default now(),
  client text check (char_length(client) <= 300)
);
create index if not exists visits_p on public.visits (participant_id, at);

alter table public.visits enable row level security;
revoke all on public.visits from anon;
grant select, insert, update, delete on public.visits to authenticated;
drop policy if exists admin_all on public.visits;
create policy admin_all on public.visits for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists own_visits_read on public.visits;
create policy own_visits_read on public.visits for select to authenticated using (participant_id = auth.uid());
drop policy if exists own_visits_write on public.visits;
create policy own_visits_write on public.visits for insert to authenticated
  with check (participant_id = auth.uid() and at > now() - interval '1 minute');

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                 and schemaname = 'public' and tablename = 'visits') then
    alter publication supabase_realtime add table public.visits;
  end if;
end $$;

-- ------------------------------------------------------------------ invites and screenshots (added 3 Dec 2026)
-- Invites: the researcher adds a participant on the dashboard, which reserves
-- the next login ID (P06, ...) and makes a one-time invite code. The person
-- types that code in the questionnaire instead of the shared study code and
-- gets the reserved ID. The shared study code still works while it is set.

alter table public.participants add column if not exists questionnaire_done boolean not null default true;

create table if not exists public.invites (
  code text primary key check (code ~ '^[A-Z0-9]{6,12}$'),
  participant_code text not null unique check (participant_code ~ '^P[0-9]+$'),
  note text not null default '' check (char_length(note) <= 200),
  created_at timestamptz not null default now(),
  used_by uuid references public.participants(user_id) on delete set null,
  used_at timestamptz
);

create or replace function public.next_participant_code() returns text
language sql stable security definer set search_path = public as $$
  select 'P' || lpad((coalesce(max(substring(c from 2)::int), 0) + 1)::text, 2, '0')
  from (select code as c from public.participants where code ~ '^P[0-9]+$'
        union all select participant_code from public.invites) x;
$$;

create or replace function public.admin_create_invite(note text default '') returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   -- no 0/O, 1/I
  c text;
  pc text;
  b bytea;
begin
  if not public.is_admin() then raise exception 'STUDY: admins only'; end if;
  perform pg_advisory_xact_lock(724150);
  pc := public.next_participant_code();
  loop
    b := extensions.gen_random_bytes(8);
    c := '';
    for i in 0..7 loop c := c || substr(alphabet, (get_byte(b, i) % 32) + 1, 1); end loop;
    exit when not exists (select 1 from public.invites where code = c);
  end loop;
  insert into public.invites (code, participant_code, note) values (c, pc, left(coalesce(note, ''), 200));
  return jsonb_build_object('code', c, 'participant_code', pc);
end $$;

create or replace function public.check_enroll_code(code text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.study_settings where key = 'enroll_code' and value <> '' and value = code)
      or exists (select 1 from public.invites i where i.code = upper(btrim(check_enroll_code.code)) and i.used_at is null);
$$;

create or replace function public.registration_open() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.study_settings where key = 'enroll_code' and value <> '')
      or exists (select 1 from public.invites where used_at is null);
$$;

-- The questionnaire answers, checked; returns the chosen paper kinds.
create or replace function public.checked_answers(m jsonb) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  q jsonb := public.questionnaire();
  kinds jsonb;
begin
  if coalesce(btrim(m->>'name'), '') = '' then raise exception 'STUDY: name missing'; end if;
  if not coalesce((q->'gender') ? (m->>'gender'), false) then raise exception 'STUDY: gender missing'; end if;
  if not coalesce((q->'role') ? (m->>'role'), false) then raise exception 'STUDY: role missing'; end if;
  if not coalesce((q->'reading_freq') ? (m->>'reading_freq'), false) then raise exception 'STUDY: reading frequency missing'; end if;
  if m->>'gender' = 'Other' and coalesce(btrim(m->>'gender_other'), '') = '' then raise exception 'STUDY: gender missing'; end if;
  if m->>'role' = 'Other' and coalesce(btrim(m->>'role_other'), '') = '' then raise exception 'STUDY: role missing'; end if;
  select coalesce(jsonb_agg(k), '[]'::jsonb) into kinds
    from jsonb_array_elements_text(coalesce(m->'paper_kinds', '[]'::jsonb)) k where (q->'paper_kinds') ? k;
  if jsonb_array_length(kinds) = 0 then raise exception 'STUDY: paper kinds missing'; end if;
  return kinds;
end $$;

-- Two ways in. (1) The researcher makes the login in the dashboard (an invite
-- plus "answers later"): the account exists at once with the reserved ID and
-- the researcher's password, and the questionnaire is asked at first sign-in.
-- (2) The person fills in the questionnaire with an invite code or the shared
-- study code and chooses a password.
create or replace function public.study_before_signup() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  m jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  later boolean := coalesce(m->>'answers_later', '') = 'true';
  new_code text;
  invite text;
  kinds jsonb := '[]'::jsonb;
begin
  if m->>'study_role' is distinct from 'participant' then
    return new;
  end if;
  if not later then kinds := public.checked_answers(m); end if;

  perform pg_advisory_xact_lock(724150);
  select i.code, i.participant_code into invite, new_code from public.invites i
  where i.code = upper(btrim(coalesce(m->>'enroll_code', ''))) and i.used_at is null;
  if invite is null then
    if later then raise exception 'STUDY: invite code not valid'; end if;
    if not exists (select 1 from public.study_settings where key = 'enroll_code' and value <> '' and value = m->>'enroll_code') then
      raise exception 'STUDY: wrong study code or invite code';
    end if;
    new_code := public.next_participant_code();
  end if;
  if later then
    insert into public.participants (user_id, code, questionnaire_done, order_group)
    values (new.id, new_code, false, case when (select count(*) from public.participants) % 2 = 0 then 'AB' else 'BA' end);
  else
    insert into public.participants (user_id, code, name, gender, gender_other, role, role_other, reading_freq,
                                     paper_kinds, order_group)
    values (new.id, new_code, left(btrim(m->>'name'), 200), m->>'gender', left(m->>'gender_other', 200), m->>'role',
            left(m->>'role_other', 200), m->>'reading_freq', kinds,
            case when (select count(*) from public.participants) % 2 = 0 then 'AB' else 'BA' end);
  end if;
  if invite is not null then
    update public.invites set used_by = new.id, used_at = now() where code = invite;
  end if;
  new.raw_user_meta_data := jsonb_build_object('study_role', 'participant', 'code', new_code);
  return new;
end $$;

-- A participant whose login the researcher made answers the questionnaire here.
create or replace function public.submit_questionnaire(answers jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  kinds jsonb := public.checked_answers(answers);
begin
  update public.participants set name = left(btrim(answers->>'name'), 200), gender = answers->>'gender',
    gender_other = left(answers->>'gender_other', 200), role = answers->>'role', role_other = left(answers->>'role_other', 200),
    reading_freq = answers->>'reading_freq', paper_kinds = kinds, questionnaire_done = true
  where user_id = auth.uid() and not questionnaire_done;
  if not found then raise exception 'STUDY: the questionnaire is already done'; end if;
end $$;

-- Screenshots: the reader draws an image of what it shows (never the rest of
-- the screen) at random moments and after interactions, uploads it to the
-- private "screens" bucket under <participant>/<session>/, and records it here.

create table if not exists public.screenshots (
  id bigint generated always as identity primary key,
  participant_id uuid not null default auth.uid() references public.participants(user_id) on delete cascade,
  session_id uuid not null references public.reading_sessions(id) on delete cascade,
  paper_id text,
  phase text,
  seq int,
  t_client double precision not null,
  trigger text not null check (trigger in ('random', 'start', 'ref_click', 'figure_open', 'zoom', 'jump', 'search',
    'outline', 'annotation', 'selection', 'look_back', 'resume')),
  block_id text check (char_length(block_id) <= 40),
  path text not null check (char_length(path) <= 200),
  width int, height int, bytes int,
  created_at timestamptz not null default now()
);
create index if not exists screenshots_ps on public.screenshots (participant_id, session_id, t_client);

create or replace function public.screenshots_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then raise exception 'STUDY: unknown session'; end if;
  if new.path not like new.participant_id::text || '/' || new.session_id::text || '/%' then
    raise exception 'STUDY: screenshot path must be <participant>/<session>/...';
  end if;
  if (select count(*) from public.screenshots where session_id = new.session_id) >= 600 then
    raise exception 'STUDY: screenshot limit for this session reached';
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.created_at := now();
  return new;
end $$;
drop trigger if exists screenshots_before_insert on public.screenshots;
create trigger screenshots_before_insert before insert on public.screenshots
  for each row execute function public.screenshots_before_insert();

do $$
declare t text;
begin
  foreach t in array array['invites', 'screenshots'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('drop policy if exists admin_all on public.%I', t);
    execute format('create policy admin_all on public.%I for all to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
end $$;
drop policy if exists own_screens_write on public.screenshots;
create policy own_screens_write on public.screenshots for insert to authenticated with check (participant_id = auth.uid());

revoke all on function public.admin_create_invite(text), public.next_participant_code() from public, anon;
grant execute on function public.admin_create_invite(text) to authenticated;
revoke all on function public.screenshots_before_insert() from public, anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('screens', 'screens', false, 800000, array['image/jpeg', 'image/webp'])
on conflict (id) do update set file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists screens_own_insert on storage.objects;
create policy screens_own_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'screens' and (storage.foldername(name))[1] = auth.uid()::text
              and exists (select 1 from public.participants where user_id = auth.uid()));
drop policy if exists screens_admin_read on storage.objects;
create policy screens_admin_read on storage.objects for select to authenticated
  using (bucket_id = 'screens' and public.is_admin());
drop policy if exists screens_admin_delete on storage.objects;
create policy screens_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = 'screens' and public.is_admin());

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                 and schemaname = 'public' and tablename = 'screenshots') then
    alter publication supabase_realtime add table public.screenshots;
  end if;
end $$;


-- ------------------------------------------------------------------ recordings (added 3 Dec 2026)
-- Short recordings of the reader page (about a minute, three per sitting),
-- made with rrweb from the page itself: the page's content, scrolling and
-- pointer, never the rest of the screen. Each is a gzipped JSON file in the
-- private "recordings" bucket under <participant>/<session>/, listed here.

create table if not exists public.recordings (
  id bigint generated always as identity primary key,
  participant_id uuid not null default auth.uid() references public.participants(user_id) on delete cascade,
  session_id uuid not null references public.reading_sessions(id) on delete cascade,
  paper_id text,
  phase text,
  k int not null check (k between 1 and 10),
  t_start double precision not null,
  t_end double precision not null check (t_end >= t_start),
  n_events int, bytes int,
  block_id text check (char_length(block_id) <= 40),
  path text not null check (char_length(path) <= 200),
  created_at timestamptz not null default now()
);
create index if not exists recordings_ps on public.recordings (participant_id, session_id, t_start);

create or replace function public.recordings_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then raise exception 'STUDY: unknown session'; end if;
  if new.path not like new.participant_id::text || '/' || new.session_id::text || '/%' then
    raise exception 'STUDY: recording path must be <participant>/<session>/...';
  end if;
  if (select count(*) from public.recordings where session_id = new.session_id) >= 10 then
    raise exception 'STUDY: recording limit for this session reached';
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.created_at := now();
  return new;
end $$;
drop trigger if exists recordings_before_insert on public.recordings;
create trigger recordings_before_insert before insert on public.recordings
  for each row execute function public.recordings_before_insert();

alter table public.recordings enable row level security;
revoke all on public.recordings from anon;
grant select, insert, update, delete on public.recordings to authenticated;
drop policy if exists admin_all on public.recordings;
create policy admin_all on public.recordings for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists own_recordings_write on public.recordings;
create policy own_recordings_write on public.recordings for insert to authenticated with check (participant_id = auth.uid());

revoke all on function public.recordings_before_insert(), public.checked_answers(jsonb) from public, anon, authenticated;
revoke all on function public.submit_questionnaire(jsonb) from public, anon;
grant execute on function public.submit_questionnaire(jsonb) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('recordings', 'recordings', false, 6000000, array['application/gzip'])
on conflict (id) do update set file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists recordings_own_insert on storage.objects;
create policy recordings_own_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'recordings' and (storage.foldername(name))[1] = auth.uid()::text
              and exists (select 1 from public.participants where user_id = auth.uid()));
drop policy if exists recordings_admin_read on storage.objects;
create policy recordings_admin_read on storage.objects for select to authenticated
  using (bucket_id = 'recordings' and public.is_admin());
drop policy if exists recordings_admin_delete on storage.objects;
create policy recordings_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = 'recordings' and public.is_admin());

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                 and schemaname = 'public' and tablename = 'recordings') then
    alter publication supabase_realtime add table public.recordings;
  end if;
end $$;

-- ------------------------------------------------------------------ read, then mark (3 Dec 2026)
-- Each paper has two steps. Reading: the reader logs what they do; no
-- screenshots or recordings. When they have reached the last page they may
-- say they have finished reading, and the paper moves to marking: they mark
-- what was difficult (text, regions of figures, sticky notes). While marking
-- nothing they do is logged (only when the sitting opens and closes);
-- screenshots and recordings are made then instead.
--   status: not_started -> reading -> marking -> finished
alter table public.assignments drop constraint if exists assignments_status_check;
alter table public.assignments add constraint assignments_status_check
  check (status in ('not_started', 'reading', 'marking', 'finished'));
alter table public.assignments add column if not exists reached_end_at timestamptz;   -- first time on the last page
alter table public.assignments add column if not exists read_at timestamptz;          -- said they finished reading

-- reading_as: how the participant is asked to read the paper. Papers they
-- picked (condition A) as its author, proofreading their own paper; papers
-- given to them (B) as a reviewer. The condition letter itself stays hidden.
drop function if exists public.my_papers();
create function public.my_papers()
returns table (paper_id text, title text, n_blocks int, ord int, status text, familiarity_paper int,
               familiarity_topic int, last_block text, last_index int, last_page int, n_pages int, reached_end boolean,
               reading_as text)
language sql stable security definer set search_path = public as $$
  select a.paper_id, p.title, p.n_blocks, a.position, a.status, a.familiarity_paper, a.familiarity_topic,
         a.last_block, a.last_index, a.last_page, a.n_pages, a.reached_end_at is not null,
         case a.condition when 'A' then 'author' else 'reviewer' end
  from public.assignments a join public.papers p on p.id = a.paper_id
  where a.participant_id = auth.uid()
  order by a.position, a.id;
$$;

-- The sitting's step comes from the paper's status, never from the browser.
create or replace function public.start_session(pid text, client jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  st text;
  ph text;
  sid uuid;
begin
  if not exists (select 1 from public.participants where user_id = auth.uid()) then raise exception 'STUDY: not a participant'; end if;
  select status into st from public.assignments where participant_id = auth.uid() and paper_id = pid;
  if st is null then raise exception 'STUDY: paper not assigned'; end if;
  if st = 'finished' then raise exception 'STUDY: this paper is finished'; end if;
  ph := case when st = 'marking' then 'annotation' else 'reading' end;
  insert into public.reading_sessions (participant_id, paper_id, phase, client)
  values (auth.uid(), pid, ph, coalesce(client, '{}'::jsonb)) returning id into sid;
  update public.assignments set status = 'reading', started_at = now()
  where participant_id = auth.uid() and paper_id = pid and status = 'not_started';
  return jsonb_build_object('session_id', sid, 'phase', ph);
end $$;

-- The reader decides when reading is finished (the appendix is optional), so
-- it can be finished at any point; reached_end_at still records whether the end
-- was reached.
create or replace function public.finish_reading(pid text) returns void
language plpgsql security definer set search_path = public as $$
declare st text;
begin
  select status into st from public.assignments where participant_id = auth.uid() and paper_id = pid;
  if st is null then raise exception 'STUDY: paper not assigned'; end if;
  if st in ('marking', 'finished') then return; end if;
  update public.assignments set status = 'marking', read_at = now() where participant_id = auth.uid() and paper_id = pid;
end $$;

create or replace function public.finish_marking(pid text) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.assignments set status = 'finished', finished_at = now()
  where participant_id = auth.uid() and paper_id = pid and status = 'marking';
  if not found then raise exception 'STUDY: this paper is not being marked'; end if;
end $$;
drop function if exists public.finish_paper(text);

-- Events: while marking only the opening and closing of the sitting are kept;
-- a page event on the last page records that the end was reached.
create or replace function public.events_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then
    raise exception 'STUDY: unknown session';
  end if;
  if s.phase = 'annotation' and new.type not in ('session_start', 'session_end') then
    return null;
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.t_server := now();
  if new.type = 'page' and (new.data->>'page') ~ '^[0-9]+$' then
    update public.assignments set last_block = coalesce(new.block_id, last_block),
      last_page = (new.data->>'page')::int,
      n_pages = case when (new.data->>'n_pages') ~ '^[0-9]+$' then (new.data->>'n_pages')::int else n_pages end,
      reached_end_at = case when reached_end_at is null and (new.data->>'n_pages') ~ '^[0-9]+$'
                              and (new.data->>'page')::int >= (new.data->>'n_pages')::int then now() else reached_end_at end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'focus' and new.block_id is not null then
    update public.assignments set last_block = new.block_id,
      last_index = case when (new.data->>'index') ~ '^[0-9]+$' then (new.data->>'index')::int else last_index end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'session_end' then
    update public.reading_sessions set ended_at = now(), end_reason = left(new.data->>'reason', 60)
    where id = new.session_id;
  end if;
  return new;
end $$;

-- Marks: only while the paper is being marked. A sticky note ('note') is
-- words beside a passage and needs no label.
do $$
declare c record;
begin
  for c in select conname, pg_get_constraintdef(oid) d from pg_constraint
           where conrelid = 'public.annotations'::regclass and contype = 'c' loop
    if c.d like '%kind = ANY%' or c.d like '%label_id IS NOT NULL%' then   -- the old kind list and label rule
      execute format('alter table public.annotations drop constraint %I', c.conname);
    end if;
  end loop;
end $$;
alter table public.annotations drop constraint if exists annotations_kind_ok;
alter table public.annotations add constraint annotations_kind_ok check (kind in ('text', 'block', 'region', 'note'));
alter table public.annotations drop constraint if exists annotations_label_ok;
alter table public.annotations add constraint annotations_label_ok
  check (kind = 'note' or label_id is not null or coalesce(btrim(custom_label), '') <> '');
alter table public.annotations drop constraint if exists annotations_note_ok;
alter table public.annotations add constraint annotations_note_ok check (kind <> 'note' or btrim(note) <> '');

create or replace function public.annotations_before_write() returns trigger
language plpgsql security definer set search_path = public as $$
declare st text;
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.assignments where participant_id = new.participant_id and paper_id = new.paper_id) then
      raise exception 'STUDY: paper not assigned';
    end if;
    -- marks can be made while reading (phase 'reading') and in step 2 ('annotation')
    select status into st from public.assignments where participant_id = new.participant_id and paper_id = new.paper_id;
    if st not in ('reading', 'marking') then
      raise exception 'STUDY: marks are made while reading or marking';
    end if;
    new.phase := case st when 'reading' then 'reading' else 'annotation' end;
    new.created_at := now();
  else
    -- participants may change only the label, their words, the note, or delete
    new.participant_id := old.participant_id; new.paper_id := old.paper_id; new.block_id := old.block_id;
    new.kind := old.kind; new.start_offset := old.start_offset; new.end_offset := old.end_offset;
    new.quote := old.quote; new.region := old.region; new.phase := old.phase; new.created_at := old.created_at;
  end if;
  new.updated_at := now();
  return new;
end $$;

-- Screenshots and recordings: only while marking.
create or replace function public.screenshots_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then raise exception 'STUDY: unknown session'; end if;
  if s.phase <> 'annotation' then raise exception 'STUDY: screenshots are taken only while marking'; end if;
  if new.path not like new.participant_id::text || '/' || new.session_id::text || '/%' then
    raise exception 'STUDY: screenshot path must be <participant>/<session>/...';
  end if;
  if (select count(*) from public.screenshots where session_id = new.session_id) >= 600 then
    raise exception 'STUDY: screenshot limit for this session reached';
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.created_at := now();
  return new;
end $$;

create or replace function public.recordings_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then raise exception 'STUDY: unknown session'; end if;
  if s.phase <> 'annotation' then raise exception 'STUDY: recordings are made only while marking'; end if;
  if new.path not like new.participant_id::text || '/' || new.session_id::text || '/%' then
    raise exception 'STUDY: recording path must be <participant>/<session>/...';
  end if;
  if (select count(*) from public.recordings where session_id = new.session_id) >= 10 then
    raise exception 'STUDY: recording limit for this session reached';
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.created_at := now();
  return new;
end $$;

insert into public.labels (name, description, color, scope, sort)
values ('Too dense / cluttered', 'A figure or part of one with too many elements to take in.', '#b5651d', 'figure', 5)
on conflict (name) do nothing;

revoke all on function public.my_papers(), public.finish_reading(text), public.finish_marking(text),
  public.start_session(text, jsonb) from public, anon;
grant execute on function public.my_papers(), public.finish_reading(text), public.finish_marking(text),
  public.start_session(text, jsonb) to authenticated;

-- ------------------------------------------------------------------ participant passwords kept for the researcher (4 Dec 2026)
-- The researcher makes each participant's password and wants to look it up
-- again. It is kept with the participant's invite: only admins can read the
-- invites table (row-level security above); participants never can.
alter table public.invites add column if not exists password text check (char_length(password) <= 100);

-- ------------------------------------------------------------------ one scrolling page, one or two columns (4 Dec 2026)
-- The reader is one long page with the paper's sections listed beside it (as on
-- arXiv). Each participant chooses once, at the start of the study, whether
-- papers are shown in one column (like arXiv's web page) or in two columns on
-- pages (like the PDF). A 'reached_end' event records that the end of the paper
-- was reached (needed before "I have finished reading").
alter table public.participants add column if not exists layout text;
alter table public.participants drop constraint if exists participants_layout_check;
alter table public.participants add constraint participants_layout_check check (layout is null or layout in ('one', 'two'));

-- New events: a jump from the list of sections, its opening on a narrow
-- screen, and reaching the end of the paper.
alter table public.events drop constraint if exists events_type_check;
alter table public.events add constraint events_type_check check (type in (
    'session_start', 'session_end', 'focus', 'scroll', 'zoom', 'pan', 'figure_open', 'figure_close',
    'ref_click', 'outline_open', 'outline_close', 'search_open', 'search_query', 'search_close',
    'visibility', 'window', 'idle_start', 'idle_end', 'heartbeat', 'selection', 'copy', 'resize',
    'annotation_create', 'annotation_update', 'annotation_delete', 'annotate_mode', 'familiarity',
    'paper_finish', 'link_out', 'help', 'error', 'page', 'section_jump', 'toc_open', 'reached_end'));

create or replace function public.set_layout(choice text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if choice is null or choice not in ('one', 'two') then raise exception 'STUDY: layout must be one or two'; end if;
  update public.participants set layout = choice where user_id = auth.uid();
  if not found then raise exception 'STUDY: not a participant'; end if;
end $$;
revoke all on function public.set_layout(text) from public, anon;
grant execute on function public.set_layout(text) to authenticated;

create or replace function public.events_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then
    raise exception 'STUDY: unknown session';
  end if;
  if s.phase = 'annotation' and new.type not in ('session_start', 'session_end') then
    return null;
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.t_server := now();
  if new.type = 'page' and (new.data->>'page') ~ '^[0-9]+$' then
    update public.assignments set last_block = coalesce(new.block_id, last_block),
      last_page = (new.data->>'page')::int,
      n_pages = case when (new.data->>'n_pages') ~ '^[0-9]+$' then (new.data->>'n_pages')::int else n_pages end,
      reached_end_at = case when reached_end_at is null and (new.data->>'n_pages') ~ '^[0-9]+$'
                              and (new.data->>'page')::int >= (new.data->>'n_pages')::int then now() else reached_end_at end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'focus' and new.block_id is not null then
    update public.assignments set last_block = new.block_id,
      last_index = case when (new.data->>'index') ~ '^[0-9]+$' then (new.data->>'index')::int else last_index end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'reached_end' then
    update public.assignments set reached_end_at = coalesce(reached_end_at, now())
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'session_end' then
    update public.reading_sessions set ended_at = now(), end_reason = left(new.data->>'reason', 60)
    where id = new.session_id;
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------ two columns: what is on screen (4 Dec 2026)
-- In two columns the reader shows no card (which of two columns is being read
-- cannot be known), so it records what is on screen instead: a 'view' event
-- each time the screen stops moving, with the passages, figures and tables on
-- it. (One column records it too, beside the card.) The passage at the top of
-- the screen is where reading continues next time.
alter table public.events drop constraint if exists events_type_check;
alter table public.events add constraint events_type_check check (type in (
    'session_start', 'session_end', 'focus', 'scroll', 'zoom', 'pan', 'figure_open', 'figure_close',
    'ref_click', 'outline_open', 'outline_close', 'search_open', 'search_query', 'search_close',
    'visibility', 'window', 'idle_start', 'idle_end', 'heartbeat', 'selection', 'copy', 'resize',
    'annotation_create', 'annotation_update', 'annotation_delete', 'annotate_mode', 'familiarity',
    'paper_finish', 'link_out', 'help', 'error', 'page', 'section_jump', 'toc_open', 'reached_end', 'view'));

create or replace function public.events_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
begin
  select participant_id, paper_id, phase into s from public.reading_sessions where id = new.session_id;
  if s is null or s.participant_id <> new.participant_id then
    raise exception 'STUDY: unknown session';
  end if;
  if s.phase = 'annotation' and new.type not in ('session_start', 'session_end') then
    return null;
  end if;
  new.paper_id := s.paper_id;
  new.phase := s.phase;
  new.t_server := now();
  if new.type = 'page' and (new.data->>'page') ~ '^[0-9]+$' then
    update public.assignments set last_block = coalesce(new.block_id, last_block),
      last_page = (new.data->>'page')::int,
      n_pages = case when (new.data->>'n_pages') ~ '^[0-9]+$' then (new.data->>'n_pages')::int else n_pages end,
      reached_end_at = case when reached_end_at is null and (new.data->>'n_pages') ~ '^[0-9]+$'
                              and (new.data->>'page')::int >= (new.data->>'n_pages')::int then now() else reached_end_at end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'focus' and new.block_id is not null then
    update public.assignments set last_block = new.block_id,
      last_index = case when (new.data->>'index') ~ '^[0-9]+$' then (new.data->>'index')::int else last_index end
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'view' and new.block_id is not null and coalesce(new.data->>'focus', '') = '' then
    -- (with a card, the passage in focus is where reading continues)
    update public.assignments set last_block = new.block_id
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'reached_end' then
    update public.assignments set reached_end_at = coalesce(reached_end_at, now())
    where participant_id = new.participant_id and paper_id = s.paper_id;
  elsif new.type = 'session_end' then
    update public.reading_sessions set ended_at = now(), end_reason = left(new.data->>'reason', 60)
    where id = new.session_id;
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------ categories by what is marked (5 Dec 2026)
-- The marking toolbox has a tab for each kind of thing in a paper (Text,
-- Equation, Table, Figure), and each kind of mark offers its own categories.
-- labels.applies lists the kinds of mark a category is offered for:
--   words        words of a passage
--   passage      a whole passage
--   equation     a whole equation, or part of one
--   table        a whole table
--   cells        rows or columns of a table
--   figure       a whole figure
--   figure_part  part of a figure
-- A label without the list (added later by hand) keeps the old rule (scope).
-- Safe to run more than once.
alter table public.labels add column if not exists applies text[];
insert into public.labels (name, description, color, scope, sort) values
  ('Hard to locate in the text', 'Could not find where the text explains this part of the figure.', '#3a86ff', 'figure', 6),
  ('Hard to interpret', 'A figure that was hard to make sense of as a whole.', '#0f4c5c', 'figure', 7)
on conflict (name) do nothing;
update public.labels set applies = v.applies, description = coalesce(v.description, public.labels.description)
from (values
  ('Difficult to follow', array['words', 'passage', 'equation', 'table', 'cells'], 'Text, an equation or a table that was hard to follow.'),
  ('Hard to locate in figure', array['words', 'passage', 'equation'], null),
  ('Terminology unclear', array['words', 'equation', 'cells'], null),
  ('Revisited repeatedly', array['passage', 'table', 'figure'], 'Went back to this several times to understand it.'),
  ('Hard to locate in the text', array['figure_part'], null),
  ('Hard to interpret visual', array['figure_part'], 'A part of a figure that was hard to make sense of.'),
  ('Too dense / cluttered', array['figure_part', 'figure'], null),
  ('Hard to interpret', array['figure'], null)
) as v(name, applies, description)
where public.labels.name = v.name;

-- ------------------------------------------------------------------ how easy the paper was to read (25 Dec 2026)
-- Four statements rated 1-7 once for each paper, after it is marked
-- (web/js/ease.js). Safe to run more than once.
alter table public.assignments add column if not exists ease_figure_there int check (ease_figure_there between 1 and 7);
alter table public.assignments add column if not exists ease_part_clear int check (ease_part_clear between 1 and 7);
alter table public.assignments add column if not exists ease_kept_place int check (ease_kept_place between 1 and 7);
alter table public.assignments add column if not exists ease_effort int check (ease_effort between 1 and 7);
alter table public.assignments add column if not exists ease_at timestamptz;

-- Asked after marking: a paper being marked, or one finished without answers.
-- Answers of a finished paper are kept as first given.
create or replace function public.set_reading_ease(pid text, figure_there int, part_clear int, kept_place int, effort int) returns void
language plpgsql security definer set search_path = public as $$
declare a record;
begin
  if figure_there is null or part_clear is null or kept_place is null or effort is null
     or least(figure_there, part_clear, kept_place, effort) < 1 or greatest(figure_there, part_clear, kept_place, effort) > 7 then
    raise exception 'STUDY: each answer must be 1-7';
  end if;
  select status, ease_at into a from public.assignments where participant_id = auth.uid() and paper_id = pid;
  if not found then raise exception 'STUDY: paper not assigned'; end if;
  if a.status not in ('marking', 'finished') then raise exception 'STUDY: this paper has not been read yet'; end if;
  if a.status = 'finished' and a.ease_at is not null then raise exception 'STUDY: this paper is already rated'; end if;
  update public.assignments set ease_figure_there = figure_there, ease_part_clear = part_clear,
    ease_kept_place = kept_place, ease_effort = effort, ease_at = now()
  where participant_id = auth.uid() and paper_id = pid;
end $$;

drop function if exists public.my_papers();
create function public.my_papers()
returns table (paper_id text, title text, n_blocks int, ord int, status text, familiarity_paper int,
               familiarity_topic int, last_block text, last_index int, last_page int, n_pages int, reached_end boolean,
               reading_as text, ease_done boolean)
language sql stable security definer set search_path = public as $$
  select a.paper_id, p.title, p.n_blocks, a.position, a.status, a.familiarity_paper, a.familiarity_topic,
         a.last_block, a.last_index, a.last_page, a.n_pages, a.reached_end_at is not null,
         case a.condition when 'A' then 'author' else 'reviewer' end, a.ease_at is not null
  from public.assignments a join public.papers p on p.id = a.paper_id
  where a.participant_id = auth.uid()
  order by a.position, a.id;
$$;
revoke all on function public.my_papers(), public.set_reading_ease(text, int, int, int, int) from public, anon;
grant execute on function public.my_papers(), public.set_reading_ease(text, int, int, int, int) to authenticated;

-- ------------------------------------------------------------------ own words of any length (30 Dec 2026)
-- "In my own words" on a mark may be as long as the participant likes (it was
-- at most 120 characters, and a longer answer was refused). No existing row is
-- changed. Run once in the Supabase SQL editor (safe to run again).
alter table public.annotations drop constraint if exists annotations_custom_label_check;

-- ------------------------------------------------------------------ marks of a finished paper stay as they are (2 Jan 2027)
-- A participant can open a finished paper again to see their marks. The page
-- offers no way to change them; this makes the database refuse it too. The
-- researcher can still set the paper back to marking. No existing row is
-- changed. Run once in the Supabase SQL editor (safe to run again).
create or replace function public.annotations_before_write() returns trigger
language plpgsql security definer set search_path = public as $$
declare st text;
begin
  select status into st from public.assignments where participant_id = coalesce(old.participant_id, new.participant_id) and paper_id = coalesce(old.paper_id, new.paper_id);
  if tg_op = 'INSERT' then
    if st is null then raise exception 'STUDY: paper not assigned'; end if;
    -- marks can be made while reading (phase 'reading') and in step 2 ('annotation')
    if st not in ('reading', 'marking') then
      raise exception 'STUDY: marks are made while reading or marking';
    end if;
    new.phase := case st when 'reading' then 'reading' else 'annotation' end;
    new.created_at := now();
  else
    if auth.uid() = old.participant_id and coalesce(st, '') not in ('reading', 'marking') then
      raise exception 'STUDY: this paper is finished, so its marks can no longer be changed';
    end if;
    -- participants may change only the label, their words, the note, or delete
    new.participant_id := old.participant_id; new.paper_id := old.paper_id; new.block_id := old.block_id;
    new.kind := old.kind; new.start_offset := old.start_offset; new.end_offset := old.end_offset;
    new.quote := old.quote; new.region := old.region; new.phase := old.phase; new.created_at := old.created_at;
  end if;
  new.updated_at := now();
  return new;
end $$;
