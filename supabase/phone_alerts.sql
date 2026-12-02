-- OPTIONAL: phone notifications when a participant starts or stops reading or
-- finishes a paper, even when the dashboard is closed. Run after schema.sql.
--
-- Uses ntfy (https://ntfy.sh): install the ntfy app, subscribe to a topic name
-- that nobody could guess (topics are public by name), then put that name in
-- study_settings:
--     insert into public.study_settings (key, value) values ('ntfy_topic', 'your-long-random-topic')
--     on conflict (key) do update set value = excluded.value;
-- Only the login ID and what happened are sent (e.g. "P03 started reading"),
-- never names, papers or text. Each participant's bell on the dashboard turns
-- their phone alerts off too. Clear the topic to stop all alerts.

create extension if not exists pg_net;

insert into public.study_settings (key, value) values ('ntfy_topic', '') on conflict do nothing;
insert into public.study_settings (key, value) values ('ntfy_server', 'https://ntfy.sh') on conflict do nothing;

create or replace function public.phone_alert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  topic text;
  server text;
  who record;
  what text;
begin
  select value into topic from public.study_settings where key = 'ntfy_topic';
  if coalesce(topic, '') = '' then return new; end if;
  select code, alarm into who from public.participants where user_id = new.participant_id;
  if who is null or not who.alarm then return new; end if;
  what := case new.type when 'session_start' then 'started reading'
                        when 'session_end' then 'stopped reading'
                        when 'paper_finish' then 'finished a paper' end;
  select coalesce(nullif(value, ''), 'https://ntfy.sh') into server from public.study_settings where key = 'ntfy_server';
  perform net.http_post(url := server,
                        body := jsonb_build_object('topic', topic, 'title', 'Reading study',
                                                   'message', who.code || ' ' || what, 'tags', jsonb_build_array('books')));
  return new;
exception when others then
  return new;   -- an alert must never stop an event from being saved
end $$;

revoke all on function public.phone_alert() from public, anon, authenticated;

drop trigger if exists phone_alert on public.events;
create trigger phone_alert after insert on public.events
  for each row when (new.type in ('session_start', 'session_end', 'paper_finish'))
  execute function public.phone_alert();
