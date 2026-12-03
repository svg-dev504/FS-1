-- Apply once in the Supabase SQL editor (paste all, Run). Same as the end of schema.sql.
-- Safe to run again. Publish the new site at the same time: the old site calls finish_paper, which this removes.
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

drop function if exists public.my_papers();
create function public.my_papers()
returns table (paper_id text, title text, n_blocks int, ord int, status text, familiarity_paper int,
               familiarity_topic int, last_block text, last_index int, last_page int, n_pages int, reached_end boolean)
language sql stable security definer set search_path = public as $$
  select a.paper_id, p.title, p.n_blocks, a.position, a.status, a.familiarity_paper, a.familiarity_topic,
         a.last_block, a.last_index, a.last_page, a.n_pages, a.reached_end_at is not null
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

-- Reading is finished only once the last page has been reached.
create or replace function public.finish_reading(pid text) returns void
language plpgsql security definer set search_path = public as $$
declare st text; reached timestamptz;
begin
  select status, reached_end_at into st, reached from public.assignments where participant_id = auth.uid() and paper_id = pid;
  if st is null then raise exception 'STUDY: paper not assigned'; end if;
  if st in ('marking', 'finished') then return; end if;
  if reached is null then raise exception 'STUDY: reach the last page first'; end if;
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
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.assignments where participant_id = new.participant_id and paper_id = new.paper_id) then
      raise exception 'STUDY: paper not assigned';
    end if;
    if not exists (select 1 from public.assignments where participant_id = new.participant_id and paper_id = new.paper_id and status = 'marking') then
      raise exception 'STUDY: marks are made after finishing reading';
    end if;
    new.phase := 'annotation';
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
