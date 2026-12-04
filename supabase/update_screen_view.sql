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
