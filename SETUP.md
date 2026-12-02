# Setting up the study website (Supabase + GitHub Pages)

About 20 minutes. You need a GitHub account and a free Supabase account.
Nothing here costs money on the free plans.

## 1. Supabase project

1. https://supabase.com → **New project**. Pick a region near your participants
   (e.g. Mumbai) and a strong database password (keep it; you will rarely need it).
2. **Authentication → Sign In / Providers → Email**:
   * Email provider **on**, **"Confirm email" OFF** (participants sign in with
     a login ID; the address behind it is made up and can't receive mail).
   * Under Authentication → Settings (or "Sign In / Providers" → User Signups):
     **"Allow new users to sign up" ON** — needed for the questionnaire.
3. **SQL Editor → New query** → paste all of `supabase/schema.sql` → **Run**.
   It should end with "Success. No rows returned".
4. Your own admin account: **Authentication → Users → Add user → Create new user**
   with your e-mail and a password, tick **Auto Confirm User**. Then in the SQL Editor:
   ```sql
   insert into public.admins (user_id)
   select id from auth.users where email = 'YOUR-EMAIL';
   ```
5. **Project Settings → API** (or "API Keys"): copy the **Project URL** and the
   **anon / publishable** key. Never the `service_role` / secret key.

Optional phone alerts: install the ntfy app, subscribe to a long random topic
name, run `supabase/phone_alerts.sql` in the SQL Editor, then
```sql
update public.study_settings set value = 'YOUR-LONG-RANDOM-TOPIC' where key = 'ntfy_topic';
```

## 2. The website

1. Fill in `web/config.js`: `supabaseUrl` and `supabaseAnonKey` from step 1.5.
2. Create a GitHub repository (e.g. `reading-study`). A free account's Pages
   site needs a **public** repository: the code, schema and scripts become
   public, which is fine — papers and participant data live only in Supabase
   (`bundles/`, `.env` and exports are git-ignored).
3. Push this folder to it (or let me do that once you have created the repository).
4. Repository → **Settings → Pages → Build and deployment → Source: GitHub Actions**.
   The workflow in `.github/workflows/pages.yml` publishes only `web/`, and
   refuses to publish if `config.js` is unfilled or holds a secret key.
5. Your site: `https://<your-user>.github.io/reading-study/`.
6. Supabase → **Authentication → URL Configuration → Site URL**: set it to that address.

## 3. Before the first participant

1. Sign in at the site with your e-mail → you land on the dashboard.
2. **Participants → Registration**: set a study code. While a code is set,
   people with the code can fill in the questionnaire (sign-in page link), or
   you can press "Register a participant now" to fill it in together.
3. Papers: on your machine
   ```powershell
   .venv\Scripts\python.exe scripts\import_arxiv.py 2401.01234v2 --out bundles
   ..\venv\Scripts\python.exe scripts\import_pdf.py paper.pdf --id short-id --out bundles
   ```
   then **Papers → Upload paper bundle**. Open **Preview** and check every figure.
   Set each section's role (method, results…) — the analysis uses it.
4. Assign two papers per participant as condition A (theirs) and B (yours), then
   **Counterbalance order**.
5. Pilot: register a test participant, read for a few minutes in another
   browser, mark something in the annotation phase, and check the dashboard,
   the Analysis view and an **Export → Everything** download. Delete the test
   participant afterwards. `scripts/simulate_reader.py` can drive a test
   participant automatically.

## Things to know

* **Free projects pause after about a week without activity.** Data is kept;
  un-pause from the Supabase dashboard. Open the dashboard at least weekly
  during the study.
* **Back up**: Export → Everything after every session. Free projects have no
  point-in-time restore.
* The dashboard's live view, sounds and desktop alerts work while the dashboard
  tab is open; phone alerts (optional) work always.
* If registration fails with an e-mail error, Supabase rejected the made-up
  domain: change `participantEmailDomain` in `web/config.js` (e.g.
  `participants.example.com`) and try again.
