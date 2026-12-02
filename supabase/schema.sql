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
--     condition (A/B) of a paper or the researcher's notes and codes.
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
    'paper_finish', 'link_out', 'help', 'error')),
  block_id text check (char_length(block_id) <= 40),
  phase text,
  data jsonb not null default '{}' check (octet_length(data::text) < 8000),
  unique (session_id, seq)
);
create index if not exists events_pp on public.events (participant_id, paper_id, t_client);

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
      'Methodology papers: Papers proposing new methods, algorithms, frameworks, or approaches.',
      'Architecture / Pipeline Design: Papers introducing or improving model architectures, or systems',
      'Experimental / Evaluation-focused: Papers primarily focused on empirical evaluations and benchmarking.',
      'Theoretical: Papers focused on mathematical formulations, proofs, or theoretical analysis.',
      'Survey / Review: Papers reviewing existing research',
      'Application-focused: Papers applying existing methods to specific domains or real-world problems.'));
$$;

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

create or replace function public.my_papers()
returns table (paper_id text, title text, n_blocks int, ord int, status text, familiarity_paper int,
               familiarity_topic int, last_block text, last_index int)
language sql stable security definer set search_path = public as $$
  select a.paper_id, p.title, p.n_blocks, a.position, a.status, a.familiarity_paper, a.familiarity_topic,
         a.last_block, a.last_index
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
-- browser); a focus event also records the reader's position for resuming.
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
  if new.type = 'focus' and new.block_id is not null then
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
