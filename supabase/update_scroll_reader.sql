-- Apply once in the Supabase SQL editor (paste all, Run). Same as the end of schema.sql.
-- Safe to run again. Publish the new site at the same time: the new reader asks
-- each participant for their layout and saves it with set_layout.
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
