-- Run once in the Supabase SQL editor (safe to run again).
-- Replaces two functions only: no table, row or answer is changed or deleted.
-- 1. Marks can be made while reading as well as in step 2. A mark made while
--    reading is stored with phase 'reading'; marks made in step 2 keep
--    'annotation' (all marks made so far keep what they have).
-- 2. my_papers also says how the participant is asked to read each paper
--    (reading_as): papers they picked (condition A) as its author, papers given
--    to them (B) as a reviewer. The condition letter itself stays hidden.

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
revoke all on function public.my_papers() from public, anon;
grant execute on function public.my_papers() to authenticated;
