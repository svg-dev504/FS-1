-- Run once in the Supabase SQL editor (safe to run again).
-- Adds the four reading ease statements asked once for each paper, after it
-- is marked (web/js/ease.js), each rated 1 (strongly disagree) to 7 (strongly
-- agree). New, empty columns and one new function; my_papers also says whether
-- a paper has been rated. No existing row, answer, event or mark is changed.
-- Run it before publishing the site that asks them; the site without it works
-- as before.
begin;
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
commit;
