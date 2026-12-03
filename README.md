# Paper reading study — focused reader, logging and live dashboard

A website for the formative study on how people read scientific papers
(text ↔ figure navigation). Participants read the paper as **pages they turn**,
like a printed paper, and on each page **one passage is in focus** while the
rest is blurred. There is no section list and no clickable references, so
every move — passage to passage, page to page, forward or back — is counted,
and reading time is tied to each passage and its section. Researchers watch live on a
participant's page, get alarms per participant, and export everything for analysis.

**Hosting**: the pages are static files on **GitHub Pages** (`web/`); data,
sign-in, files and live updates are on **Supabase** (`supabase/schema.sql`).
Set-up steps: **[SETUP.md](SETUP.md)**.

```
researcher  ──► admin.html: + Add participant → login ID + password for that person
participant ──► sign in ──► questionnaire (first time only) ──► home.html (papers in counterbalanced order) ──► read.html?paper=<id>
researcher  ──► admin.html  Participants (each: Live · Papers · Sittings · Analysis) · Paper list · Data
your machine──► scripts/ (make paper bundles, pattern-agent notes, local dev server)
            ──► analysis/analyze.py (export → CSV tables)
```

## What gets recorded

Every event carries participant, paper, session, a per-session sequence number,
the reader's clock time (ms), the passage at the top of the page and the study phase. Each sitting also records the browser's page area and the screen size (px). Paper and
phase are filled in by the database from the session, never by the browser.

| Plan measure | Event(s) | Computed (`web/js/analytics.js` = `app/analytics.py`) as |
|---|---|---|
| Page transitions | `page` (`page`, `from`, `distance`, `method`: button, key; marks in the marking phase) | every turn; forward / back; jumps of 2+ pages; turns per minute; *settled* turns (page held ≥ 1.5 s) |
| Backward transitions, revisits | `page.dir`, `distance` | backward turns, returns to a page already read, look-backs of 2+ pages |
| Scroll distance | `scroll` (1 s batches) | px scrolled inside a page (only when the page is larger than the window) |
| Page dwell | `page` + `visibility`, `idle_start/end`, `session_end` | active time per page (hidden tab and idle spells left out) |
| Scrolling within a page, passage dwell, re-reading | `focus` (`from`, `method`: wheel, key, touch, scroll (scrollbar); `via: page` when a turn moved it; `section`), `scroll` (`wheel_dy`) | moves within pages, moves back; active time per passage and per section; passages read again (a settled return to a passage already read); wheel movement |
| Zoom (page vs figure) | `zoom` (`target` page / figure, `from`, `to`, `method`), `pan` | count and magnitude (Σ\|log2 ratio\|), separately for the page and for figures |
| Figure revisits, inspection | pages holding a figure, `figure_open/close`, `focus` | visits, time on screen, return visits in focus, times and time enlarged, zooms, per figure; the figure enlarged most, returned to most, and with the most moves to and from passages that mention it |
| Text ↔ figure transitions | page turns + which pages mention which figure; `focus` on figures and captions | text→figure, figure→text (pages and passages), and whether the passage mentions that figure (a cross-reference); switches between a figure and its own caption |
| Every move (traversal) | `focus`, `page`, `session_start` | each unit held in focus, in order, like a game record: `§3.2 ¶4` for text (tables count as passages), `Figure 2`, `Figure 2 caption`; the page and sitting it was read in; the kind of move (next, skip ahead, back, to a figure, back to the text, figure ↔ caption); section changes. Dashboard: *Every move*; export: `moves.csv` / `traversal.csv` |
| Repeated cross-referencing | — | going to the same figure again from the same page of text |
| Duration, sittings, pauses, resumption | `session_start/end` (with time zone), `visibility`, `idle_*`, `heartbeat` | reading time over all sittings; number of sittings; same day or over how many days; breaks between sittings; pauses inside a sitting; time to first action after resuming; whether they turned back first |
| Reading order | `page`, `focus` | the sequence of pages read, e.g. `1 2 3 2 5 …`, and of passages |
| Annotations | `annotation_*` + the annotations table | counts per label and page |

Besides events, the marks are kept, and the researcher sees them on an
**annotated copy** of the paper. No screenshots or page recordings are made
(until 4 Dec 2026 they were, in the marking step; taking them froze the page
for seconds, so they were dropped). The `screenshots` and `recordings` tables
and buckets stay in the schema, unused.

Inactivity is **interaction continuity**, not attention. Closing the paper
ends a sitting; opening it again starts the next one on the same page.
Thresholds (settle, pause) and the phase (reading / annotation) are parameters in
the dashboard and in `analysis/analyze.py`.

**Units.** A figure's caption is a unit of its own, shown right below the
figure and blurred until it is in focus, so every look from a figure to its
caption and back is a move. A float holding several captioned figures side by
side is split into one figure per caption (`web/js/captions.js`). Each display
equation is a unit of its own too, split out of the paragraph around it
(`web/js/equations.js`; the text before and after stay passages). Tables,
equations (and algorithms) are read as text: shown whole in the page (shrunk to
the column when wider) and counted as passages of their section. Both splits
are made when a paper is loaded, so they apply to papers stored earlier; the
first part keeps the block's id.

## The reader
* **Reading phase**: one page at a time with a page-turn effect; on the page,
  one passage is sharp and the rest blurred, section headings included until
  the reader reaches them. The page scrolls freely and smoothly (wheel,
  trackpad, touch); the passage under the reading line (a little above the
  middle of the window) is the one in focus, so the highlight follows the
  scrolling. ↓ / ↑ and Space glide to the next or previous passage. Pages turn
  only with **‹ Previous / Next ›** in the top bar (always in view) or ← / →;
  scrolling and clicking never turn a page. No page numbers are shown (they are
  logged): a bar along the top shows how far through the paper they are.
  There is no search (Ctrl+F is blocked; the attempt is logged), no section
  list and no clickable references. Click a figure in focus for the zoom/pan
  viewer. The first time a paper is opened a welcome explains how to read it
  and asks, once, how familiar the paper and its topic are (1–5).
* **Each paper has two steps.** Step 1, reading: *Close paper* offers *Close for
  now* (keeps their place; opening it again continues there as a new sitting)
  and, once they have reached the last page, *I have finished reading*. That
  opens step 2, marking: the same pages without blur and with an orange frame,
  a small toolbox at the top (highlight text and choose the kind of difficulty;
  click an equation or a table to mark all of it; draw a box on a figure or
  table — hard to understand, too dense, …; sticky notes beside a passage) and a
  short tutorial that can be skipped. The progress bar stays at the top. Clicking
  a mark offers **Adjust** (drag the ends of a highlight; move or resize a box —
  a whole figure or table becomes a box that can be shrunk; move a whole-passage
  mark to another passage), **Change what it says** and **Delete**. An adjusted
  mark is saved anew and the old one kept as deleted. Nothing is
  logged while marking — only the marks are saved. *I have finished marking*
  ends the paper. The researcher sees the marks on the **annotated copy**:
  the paper as the participant left it, read only (`read.html?paper=…&of=P03`).
* If saving fails the reader keeps everything and shows a warning; unsent events
  go out when the connection returns, or with a keepalive request on leaving.

## The dashboard
Three tabs, each view with its own address (Back works). Light and night mode.
* **Participants**: *+ Add participant* makes the next login ID with a
  password (kept, and shown in the list and on their page, so you can look it
  up again); the person answers the questionnaire at first sign-in. The list
  shows who is reading now. Click a participant: at the top their password,
  *Download their data* and *Delete participant*, then four pages:
  * *Live* (opens first while they are online): what they are doing right
    now, which paper and step, where they are, the pages so far, and a log of
    each step as it happens. Alerts by sound and desktop notification; a bell
    per participant. Each participant has their own, so several can read at
    once. *Download the activity log (.csv)* gives all of it, oldest first
    (also `activity.csv` in each participant's folder of the export).
  * *Papers*: their papers, and **Assign a paper** by arXiv ID (it is fetched
    from arxiv.org in the browser, converted, stored, and added to their list).
    Each paper shows its step (Not started / Reading / Marking / Done), which
    you can change by hand; *Preview* opens it as they see it now;
    *Annotated copy* (once they are marking) shows their marks on the paper.
  * *Sittings*: each time they opened a paper, told step by step (which
    pages, which figures were on them).
  * *Analysis*: the three study questions — A how they moved through the pages,
    B how they used figures, C how continuous it was over sittings — each
    measure with a one-line meaning; the order the pages were read; every move,
    in order, unit by unit (*Every move*); where the
    time went (per section, the passages with the most time, the passages read
    again); a table of sittings (when, same day or not, breaks); what they marked as
    difficult; moments worth asking about.
* **Paper list**: every paper added so far, by arXiv ID, to assign from.
* **Data**: download everything (one folder per participant, one per paper
  inside it: a summary, sittings, page order, time per page, figures, marks,
  and a folder per sitting with its timeline, plus the raw tables for `analysis/analyze.py`), and the
  measures for everyone side by side.

## Security
Row-level security on every table: participants can read only their own data
and write only their own events and marks; they never see conditions or
researcher notes. Papers are in a private bucket readable only by the
participants they are assigned to. The site holds only the public anon key.

## Tests
```powershell
.venv\Scripts\python.exe -m unittest discover -s tests -t .      # measures, importer, agent checks
.venv\Scripts\python.exe tests\js\make_fixtures.py; node tests\js\parity.mjs   # browser = Python, 202 streams
cd tests\sql; npm install; node schema_test.mjs                   # schema + permissions in real Postgres (PGlite)
```
The reader can be tried without signing in: run `.venv\Scripts\python.exe scripts\dev_server.py 8767 .`
and open `http://localhost:8767/tests/reader/read.html?paper=2312.00752` (add
`&last_page=7` to try resuming, `&status=marking` for marking, `&reached_end=1`
to allow finishing reading). It uses
stand-ins for the database and keeps the events in `window.__events`.

## Files
```
web/                 the website (GitHub Pages): pages, css/, js/ (sb, reader, logger, live, data, analytics, charts)
web/config.js        Supabase URL + anon key, reader options
supabase/            schema.sql (tables, RLS, functions, storage, realtime), phone_alerts.sql (optional)
scripts/             import_arxiv.py, import_pdf.py (docling), agent_note.py, dev_server.py
app/                 Python library for the scripts: analytics, ingest, agent (+ prompts/)
analysis/analyze.py  export zip → CSV tables
tests/               Python tests, tests/js parity, tests/sql schema tests, tests/reader (reader with stand-in data)
.github/workflows/   publishes web/ to GitHub Pages
```
