-- ------------------------------------------------------------------ own words of any length (30 Dec 2026)
-- "In my own words" on a mark may be as long as the participant likes (it was
-- at most 120 characters, and a longer answer was refused). No existing row is
-- changed. Run once in the Supabase SQL editor (safe to run again).
alter table public.annotations drop constraint if exists annotations_custom_label_check;
