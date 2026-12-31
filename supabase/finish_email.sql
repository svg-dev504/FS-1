-- OPTIONAL: an email to the researcher when a participant finishes the last
-- paper on their list, also while the dashboard is closed. Run after schema.sql
-- (running it again is harmless).
--
-- Emails go out through Resend (https://resend.com). On its free plan, without a
-- domain of your own, it can only send to the address you signed up with, which
-- is all this needs. Make an API key there with "Sending access", then keep
-- the key and that address in Supabase's Vault (Integrations > Vault > Add new
-- secret), under exactly these names:
--     resend_key     the API key
--     notify_email   the address you signed up to Resend with
-- They are stored encrypted, are never sent to the website and never go into a
-- download. To try it:
--     select public.email_researcher('Test from FS-1', 'Emails work.');
-- To see how the last sends went (status_code 200 = accepted by Resend):
--     select id, status_code, content, error_msg from net._http_response order by id desc limit 5;
-- To stop the emails: drop trigger if exists finish_email on public.assignments;
--
-- Only the login ID and the number of papers are sent, never names, titles or text.

create extension if not exists pg_net;
create extension if not exists supabase_vault with schema vault;

create or replace function public.email_researcher(subject text, message text) returns text
language plpgsql security definer set search_path = public as $$
declare
  k text;
  addr text;
begin
  select trim(decrypted_secret) into k from vault.decrypted_secrets where name = 'resend_key';
  select trim(decrypted_secret) into addr from vault.decrypted_secrets where name = 'notify_email';
  if coalesce(k, '') = '' or coalesce(addr, '') = '' then return 'not sent: resend_key or notify_email is missing in the Vault'; end if;
  perform net.http_post(
    url := 'https://api.resend.com/emails',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || k),
    body := jsonb_build_object('from', 'Reading study <onboarding@resend.dev>', 'to', jsonb_build_array(addr),
                               'subject', subject, 'text', message),
    timeout_milliseconds := 10000);
  return 'handed over for sending';
end $$;

-- Only when the participant finishes it themselves (not when a researcher sets
-- the step by hand), and only when nothing on their list is left.
create or replace function public.finish_email() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  who text;
  n int;
begin
  if auth.uid() is distinct from new.participant_id then return new; end if;
  if exists (select 1 from public.assignments where participant_id = new.participant_id and status <> 'finished') then return new; end if;
  select code into who from public.participants where user_id = new.participant_id;
  select count(*) into n from public.assignments where participant_id = new.participant_id;
  perform public.email_researcher(who || ' has finished the study',
    who || ' has finished ' || case when n = 1 then 'the 1 paper' else 'all ' || n || ' papers' end || ' on their list. Open the dashboard to see their reading and marks.');
  return new;
exception when others then
  return new;   -- an email must never stop a participant from finishing
end $$;

revoke all on function public.email_researcher(text, text) from public, anon, authenticated;
revoke all on function public.finish_email() from public, anon, authenticated;

drop trigger if exists finish_email on public.assignments;
create trigger finish_email after update of status on public.assignments
  for each row when (new.status = 'finished' and old.status is distinct from new.status)
  execute function public.finish_email();
