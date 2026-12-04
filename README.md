# Paper reading study — focused reader, logging and live dashboard

A website for the formative study on how people read scientific papers
(text ↔ figure navigation). Participants read the paper the way arXiv shows it
on the web: **one long scrolling page** with the paper's **sections listed
beside it**. Each participant chooses at the start of the study whether papers
are laid out in **one column** (like arXiv's web page) or **two columns**
(the paper's own **PDF**, page after page). A light **card marks the passage they are on**; nothing
is blurred. Picking a section in the list jumps there and is recorded as a
jump; there are no clickable references, so every other move is scrolling.
Reading time is tied to each passage and its section. Researchers watch live on
a participant's page, get alarms per participant, and export everything for
analysis.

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
the reader's clock time (ms), the passage in focus and the study phase. Each sitting also records the browser's page area and the screen size (px). Paper and
phase are filled in by the database from the session, never by the browser.

| Plan measure | Event(s) | Computed (`web/js/analytics.js` = `app/analytics.py`) as |
|---|---|---|
| Section list | `section_jump` (`to_section`, `to_title`, `level`, `from_section`, `from_block`, `distance` in sections, `dir`), `toc_open` (narrow screens) | jumps; back / ahead; different sections picked; the section picked most. Dashboard: *Jumps with the list of sections*; export: `jumps.csv` |
| Scrolling, passage dwell, re-reading | `focus` (`from`, `method`: wheel, key, touch, scroll (scrollbar), list; `via: list` after a jump; `section`; `column` in two columns), `scroll` (`wheel_dy`) | passage changes by scrolling, moves back; active time per passage and per section; passages read again (a settled return to a passage already read); wheel movement |
| Reaching the end | `reached_end` | needed before *I have finished reading* |
| Layout | `session_start` (`layout`: one / two; `n_units`), `page` (two columns only: the page under the reading line) | one or two columns. Pages only say where something sits; nothing is measured by page |
| Zoom (page vs figure) | `zoom` (`target` page / figure, `from`, `to`, `method`), `pan` | count and magnitude (Σ\|log2 ratio\|), separately for the page and for figures |
| Figure inspection | `figure_open/close`, `focus` | time in focus, return visits in focus, times and time enlarged, zooms, per figure; the figure enlarged most, returned to most, and with the most moves to and from passages that mention it |
| Text ↔ figure transitions | `focus` on figures and captions; which passages mention which figure | text→figure, figure→text, and whether the passage mentions that figure (a cross-reference); switches between a figure and its own caption |
| Every move (traversal) | `focus`, `session_start` | each unit held in focus, in order, like a game record: `§3.2 ¶4` for text (tables count as passages), `Figure 2`, `Figure 2 caption`; the sitting it was read in; the kind of move (next, skip ahead, back, to a figure, back to the text, figure ↔ caption); section changes; whether it was a jump with the section list (`[list]`). Dashboard: *Every move*; export: `moves.csv` / `traversal.csv` |
| Duration, sittings, pauses, resumption | `session_start/end` (with time zone), `visibility`, `idle_*`, `heartbeat` | reading time over all sittings; number of sittings; same day or over how many days; breaks between sittings; pauses inside a sitting; time to first action after resuming; whether they went back first (scrolling up or picking an earlier section) |
| Reading order | `focus` | the sequence of passages read |
| Annotations | `annotation_*` + the annotations table | counts per label and passage |

Besides events, the marks are kept, and the researcher sees them on an
**annotated copy** of the paper. No screenshots or page recordings are made
(until 4 Dec 2026 they were, in the marking step; taking them froze the page
for seconds, so they were dropped). The `screenshots` and `recordings` tables
and buckets stay in the schema, unused.

Inactivity is **interaction continuity**, not attention. Closing the paper
ends a sitting; opening it again starts the next one at the same passage.
Thresholds (settle, pause) and the phase (reading / annotation) are parameters in
the dashboard and in `analysis/analyze.py`.

**Units.** A figure's caption is a unit of its own, shown right below the
figure, so every look from a figure to its
caption and back is a move. A float holding several captioned figures side by
side is split into one figure per caption (`web/js/captions.js`). Each display
equation is a unit of its own too, split out of the paragraph around it
(`web/js/equations.js`; the text before and after stay passages). Tables,
equations (and algorithms) are read as text: shown whole (shrunk to
the column when wider) and counted as passages of their section. Both splits
are made when a paper is loaded, so they apply to papers stored earlier; the
first part keeps the block's id.

## The reader
* **Layout**: the first time they open a paper, the welcome asks once (for the
  whole study) whether to show papers in one column, like arXiv's web page, or
  in two columns, the paper's own PDF. The researcher can change it on the
  participant's page. In two columns the reader shows the PDF's pages one under
  the other, scaled to the window. Every passage, caption, table, equation and
  figure of the web version is found on the PDF's pages by its words
  (`web/js/pdfmap.js`; a figure is the picture above or below its caption), so
  the card moves over the PDF from passage to passage and all measures stay
  the same in both layouts. The PDF is kept with the paper when it is added
  (`paper.pdf`; papers added before this are given theirs the next time they
  are added to someone, and until then the reader takes it from arXiv). If the
  PDF cannot be loaded or fewer than 60% of the passages are found on it, the
  reader sets the web version on two-column pages instead; `session_start`
  records which (`pdf`: found passages, figures, words). Marking (step 2) and
  the annotated copy in two columns use pages set from the web version, since
  marks point at its words.
* **Reading phase**: the paper is one page that scrolls freely (wheel,
  trackpad, touch, keys), centred in the window, with the list of sections in
  the left margin (a drawer on narrow screens) showing where they are. The
  passage under the reading line (a little above the middle of the window) is
  the one in focus and has a light card around it; in two columns, the one in
  the column under the pointer. Picking a section in the list goes straight to
  it. A bar along the top shows how far through the paper they are. There is
  no search (Ctrl+F is blocked; the attempt is logged) and no clickable
  references. Click a figure in focus for the zoom/pan viewer. The first time a
  paper is opened a welcome explains how to read it and asks, once, how
  familiar the paper and its topic are (1–5).
* **Each paper has two steps.** Step 1, reading: *Close paper* offers *Close for
  now* (keeps their place; opening it again continues there as a new sitting)
  and, once they have reached the end of the paper, *I have finished reading*. That
  opens step 2, marking: the same paper in the same layout, with an orange frame,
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
  shows who is reading now. Click a participant: at the top their password, their layout (changeable),
  *Download their data* and *Delete participant*, then four pages:
  * *Live* (opens first while they are online): what they are doing right
    now, which paper and step, which passage they are on, and a log of
    each step as it happens. Alerts by sound and desktop notification; a bell
    per participant. Each participant has their own, so several can read at
    once. *Download the activity log (.csv)* gives all of it, oldest first
    (also `activity.csv` in each participant's folder of the export).
  * *Papers*: their papers, and **Assign a paper** by arXiv ID (it is fetched
    from arxiv.org in the browser, converted, stored, and added to their list).
    Each paper shows its step (Not started / Reading / Marking / Done), which
    you can change by hand; *Preview* opens it as they see it now;
    *Annotated copy* (once they are marking) shows their marks on the paper.
  * *Sittings*: each time they opened a paper, told section by section (the
    passages and figures read in each, jumps with the section list).
  * *Analysis*: the three study questions — A how they moved through the paper
    (scrolling, jumps with the section list, passages read again),
    B how they used figures, C how continuous it was over sittings — each
    measure with a one-line meaning; every jump with the section list; every move,
    in order, unit by unit (*Every move*); where the
    time went (per section, the passages with the most time, the passages read
    again); a table of sittings (when, same day or not, breaks); what they marked as
    difficult; moments worth asking about.
* **Paper list**: every paper added so far, by arXiv ID, to assign from.
* **Data**: download everything (one folder per participant, one per paper
  inside it: a summary, sittings, jumps, passages, sections, moves, figures, marks,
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
.venv\Scripts\python.exe tests\js\make_fixtures.py; node tests\js\parity.mjs   # browser = Python, 262 streams
cd tests\sql; npm install; node schema_test.mjs                   # schema + permissions in real Postgres (PGlite)
cd tests\js; npm install; node pdfmap_check.mjs                    # passages found on the PDF pages
```
`pdfmap_check.mjs` needs arXiv's web page in `tests/js/arxiv_pages/<id>.html`
and the PDF in `tests/js/arxiv_pdfs/<id>.pdf` (not committed); with `--show` it
lists where every unit was placed. The test reader uses a PDF saved there, else
arXiv's.
The reader can be tried without signing in: run `.venv\Scripts\python.exe scripts\dev_server.py 8767 .`
and open `http://localhost:8767/tests/reader/read.html?paper=2312.00752` (add
`&layout=two` for two columns, `&last_block=<id>` to try resuming, `&status=marking`
for marking, `&reached_end=1` to allow finishing reading). It uses
stand-ins for the database and keeps the events in `window.__events`.
The dashboard can be tried the same way: record a reading with the test reader
(one column, then `&layout=two`), save it from the console with
`localStorage.setItem('fs1_mock_events_one', JSON.stringify(__events))` (or
`fs1_mock_events_two`), then open
`http://localhost:8767/tests/admin/admin.html?paper=2312.00752`: participants T01
(one column) and T02 (two columns) show those readings.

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
