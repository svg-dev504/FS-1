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
