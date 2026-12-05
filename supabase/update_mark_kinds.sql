-- ------------------------------------------------------------------ categories by what is marked (5 Dec 2026)
-- The marking toolbox has a tab for each kind of thing in a paper (Text,
-- Equation, Table, Figure), and each kind of mark offers its own categories.
-- labels.applies lists the kinds of mark a category is offered for:
--   words        words of a passage
--   passage      a whole passage
--   equation     a whole equation, or part of one
--   table        a whole table
--   cells        rows or columns of a table
--   figure       a whole figure
--   figure_part  part of a figure
-- A label without the list (added later by hand) keeps the old rule (scope).
-- Safe to run more than once.
alter table public.labels add column if not exists applies text[];
insert into public.labels (name, description, color, scope, sort) values
  ('Hard to locate in the text', 'Could not find where the text explains this part of the figure.', '#3a86ff', 'figure', 6),
  ('Hard to interpret', 'A figure that was hard to make sense of as a whole.', '#0f4c5c', 'figure', 7)
on conflict (name) do nothing;
update public.labels set applies = v.applies, description = coalesce(v.description, public.labels.description)
from (values
  ('Difficult to follow', array['words', 'passage', 'equation', 'table', 'cells'], 'Text, an equation or a table that was hard to follow.'),
  ('Hard to locate in figure', array['words', 'passage', 'equation'], null),
  ('Terminology unclear', array['words', 'equation', 'cells'], null),
  ('Revisited repeatedly', array['passage', 'table', 'figure'], 'Went back to this several times to understand it.'),
  ('Hard to locate in the text', array['figure_part'], null),
  ('Hard to interpret visual', array['figure_part'], 'A part of a figure that was hard to make sense of.'),
  ('Too dense / cluttered', array['figure_part', 'figure'], null),
  ('Hard to interpret', array['figure'], null)
) as v(name, applies, description)
where public.labels.name = v.name;
