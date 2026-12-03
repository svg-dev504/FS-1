-- Apply once in the Supabase SQL editor (paste all, Run). Same as the end of schema.sql. Safe to run again.
-- ------------------------------------------------------------------ participant passwords kept for the researcher (4 Dec 2026)
-- The researcher makes each participant's password and wants to look it up
-- again. It is kept with the participant's invite: only admins can read the
-- invites table (row-level security above); participants never can.
alter table public.invites add column if not exists password text check (char_length(password) <= 100);
