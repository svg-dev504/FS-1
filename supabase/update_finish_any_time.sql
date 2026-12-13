-- Run once in the Supabase SQL editor (safe to run again).
-- 1. Reading can be finished at any point: the appendix is optional, so the
--    reader decides when they are done (reached_end_at still records whether
--    the end was reached).
-- 2. Questionnaire: "frameworks" moves from Methodology papers to
--    Architecture / Pipeline Design. Answers already given keep their old wording.

create or replace function public.finish_reading(pid text) returns void
language plpgsql security definer set search_path = public as $$
declare st text;
begin
  select status into st from public.assignments where participant_id = auth.uid() and paper_id = pid;
  if st is null then raise exception 'STUDY: paper not assigned'; end if;
  if st in ('marking', 'finished') then return; end if;
  update public.assignments set status = 'marking', read_at = now() where participant_id = auth.uid() and paper_id = pid;
end $$;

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
