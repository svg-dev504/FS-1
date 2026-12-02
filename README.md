# Paper reading study — focused reader, logging and live dashboard

A website for the formative study on how people read scientific papers
(text ↔ figure navigation). Participants read in a **focused reader** that
shows one block at a time (paragraph, figure, table, algorithm) and blurs the
rest, so every move is explicit and logged. Researchers watch live on a
dashboard, get alarms per participant, and export everything for analysis.

**Hosting**: the pages are static files on **GitHub Pages** (`web/`); data,
sign-in, files and live updates are on **Supabase** (`supabase/schema.sql`).
Set-up steps: **[SETUP.md](SETUP.md)**.

```
participant ──► register.html (questionnaire, once) ──► login ID + password
            ──► home.html (papers in counterbalanced order) ──► read.html?paper=<id>
researcher  ──► admin.html  Live · Participants · Papers · Annotations · Compare · Export
your machine──► scripts/ (make paper bundles, pattern-agent notes, pilot simulator)
            ──► analysis/analyze.py (export → CSV tables)
```

## What gets recorded

Every event carries participant, paper, session, a per-session sequence number,
the reader's clock time (ms), the block in focus and the study phase. Paper and
phase are filled in by the database from the session, never by the browser.

| Plan measure | Event(s) | Computed (`web/js/analytics.js` = `app/analytics.py`) as |
|---|---|---|
| Page transitions → **block transitions** | `focus` (with `method`: wheel, key, touch, click, ref, outline, search, back, scroll) | every focus change; *settled* transitions between blocks held ≥ 1.5 s (passing through blurred blocks is not counted) |
| Backward transitions, revisits | `focus.dir`, `distance` | backward / jump counts, revisits, linearity, coverage |
| Scroll distance | `scroll` (1 s batches) | total and inside-tall-block px |
| Dwell time | focus + `visibility`, `idle_start/end`, `session_end` | active time per block / section / section role (hidden tab and idle spells excluded) |
| Zoom (text vs figure) | `zoom` (`target`, `from`, `to`, `method`), `pan` | count and magnitude (Σ\|log2 ratio\|), per figure |
| Figure revisits, inspection | focus on visual blocks, `figure_open/close` | visits, dwell, viewer time, zooms, first seen before/after citing text |
| Text ↔ figure transitions | settled visits + the paper's own reference links | text→figure, figure→text, and how many go to/from a paragraph that **cites** that figure |
| Repeated cross-referencing | — | *episodes*: returns to the same figure with text read in between, within a window |
| Duration, pauses, resumption | `session_*`, `visibility`, `idle_*`, `heartbeat` | span, active time, sittings, pauses > threshold, time to first interaction after returning, look-back after resuming |
| Annotations | `annotation_*` + the annotations table | counts per label × section role × block type |

Inactivity is **interaction continuity**, not attention. Thresholds (settle,
pause, cross-ref window) and the phase (reading / annotation) are parameters in
the dashboard and in `analysis/analyze.py`.

## The reader
* **Reading phase**: one block in focus, the rest blurred. Wheel / ↑↓ / Space / swipe,
  click any blurred block, the section list, search (Ctrl+F), or in-text references;
  Alt+← returns from a jump. Click a figure (or Enter) for the zoom/pan viewer.
  Familiarity with the paper and its topic (1–5) is asked once per paper.
* **Annotation phase** (switched per participant on the dashboard, pushed live):
  blur off, free scrolling (still logged), marks on a text selection, a whole
  block, or a box on part of a figure/table, each with a label and/or the
  participant's own words and a note. Researchers add their own codes.
* If saving fails the reader keeps everything and shows a warning; unsent events
  go out when the connection returns, or with a keepalive request on leaving.

## The dashboard
Live status cards (reading / idle / tab hidden / silent / offline) with alarms
(sound, toast, desktop notification, a bell per participant), the Analysis view
per participant × paper (measures, reading trace, dwell per block/section/role,
episodes, figures, annotations, pattern-agent notes), papers (upload, preview,
titles, section roles), annotations by label, Compare (A vs B across
participants) and Export (zip and CSVs, built in the browser).

## Security
Row-level security on every table: participants can read only their own data
and write only their own events and marks; they never see conditions or
researcher notes. Papers are in a private bucket readable only by the
participants they are assigned to. The site holds only the public anon key.

## Live demonstration without people
Register a few TEST participants, assign them papers, and put their login IDs
and passwords in `notes/demo_accounts.json` (`{"P03": {"password": "..."}}`;
`notes/` is never committed). Then double-click `Start demo readers.bat` (or run
`scripts/demo_readers.py`): each test participant signs in, reads its assigned
papers in order at a chosen speed, and signs out, while the dashboard's Live
tab shows it happening. Their data is stored like anyone's; remove the test
participants afterwards.

## Tests
```powershell
.venv\Scripts\python.exe -m unittest discover -s tests -t .      # measures, importer, agent checks
.venv\Scripts\python.exe tests\js\make_fixtures.py; node tests\js\parity.mjs   # browser = Python, 201 streams
cd tests\sql; npm install; node schema_test.mjs                   # schema + permissions in real Postgres (PGlite)
```

## Files
```
web/                 the website (GitHub Pages): pages, css/, js/ (sb, reader, logger, live, data, analytics, charts)
web/config.js        Supabase URL + anon key, reader options
supabase/            schema.sql (tables, RLS, functions, storage, realtime), phone_alerts.sql (optional)
scripts/             import_arxiv.py, import_pdf.py (docling), agent_note.py, simulate_reader.py, demo_readers.py, dev_server.py
app/                 Python library for the scripts: analytics, ingest, agent (+ prompts/)
analysis/analyze.py  export zip → CSV tables
tests/               Python tests, tests/js parity, tests/sql schema tests
.github/workflows/   publishes web/ to GitHub Pages
```
