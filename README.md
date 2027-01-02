# Paper reading study — focused reader, logging and live dashboard

A website for the formative study on how people read scientific papers
(text ↔ figure navigation). Participants read the paper the way arXiv shows it
on the web: **one long scrolling page** with the paper's **sections listed
beside it**, on a white page, in **one column for every paper**. A light
**card marks the passage they are on**. Nothing is blurred. (Until 22 Dec 2026
papers printed in two columns could also be read as the paper's own PDF pages,
in two columns; that option is gone. The analysis still handles readings made
that way, and the notes on two columns below describe them.) Picking a section in the list jumps there and is recorded as a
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
| Section list | `section_jump` (`to_section`, `to_title`, `level`, `from_section`, `from_block`, `distance` in sections, `dir`), `toc_open` (narrow screens) | jumps; back / ahead; different sections picked; the section picked most. Dashboard: *Jumps with the list of sections*; export: the jumps between sections are in `jumps.csv` and `section_order.csv` |
| Scrolling, passage dwell, re-reading (one column) | `focus` (`from`, `method`: wheel, key, touch, scroll (scrollbar), list; `via: list` after a jump; `section`), `scroll` (`wheel_dy`) | passage changes by scrolling, moves back; active time per passage and per section; passages read again (a settled return to a passage already read); wheel movement |
| What is on screen (both layouts; the only record of where they read in two columns) | `view` each time the screen stops moving (`y`, `h`: where the screen is in the paper and how much it shows, as fractions of its length; `units`: `[id, share of the unit on screen, share of the screen's height it takes]`; `page`; `focus`: the card's passage or null; `block_id`: the first non-empty passage starting on screen) | screens (a view held at least the settle time); moves of the screen and moves back up (more than a quarter of a screen); **going back**: a screen entirely above the furthest place read so far, until they return there (from and to which section, how many screens back, figures and tables it brought on screen, whether they came back); per figure and table: time on screen, back on screen, gone back to (a unit is on screen when at least half of it shows or it fills 40% of the screen's height); time on screen per section. Dashboard: *Every screen*; export: `screens.csv` |
| Reaching the end | `reached_end` | needed before *I have finished reading* |
| Layout | `session_start` (`layout`: one / two; `n_units`), `page` (two columns only: the page under the reading line) | one or two columns. Pages only say where something sits; nothing is measured by page |
| Zoom (page vs figure vs table) | `zoom` (`target` page / figure / table, `from`, `to`, `method`), `pan` | count and magnitude (Σ\|log2 ratio\|), separately for the page, figures and tables |
| Figure and table inspection | `figure_open/close` (`type` figure / table), `focus` | time in focus, return visits in focus, times and time enlarged, zooms, per figure and per table; the figure enlarged most, returned to most, and with the most moves to and from passages that mention it |
| Text ↔ figure transitions | `focus` on figures and captions; which passages mention which figure | text→figure, figure→text, and whether the passage mentions that figure (a cross-reference); switches between a figure and its own caption; **repeated cross-referencing**: a passage and a figure moved between, one straight after the other, at least twice |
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

**What the importer rebuilds** (`web/js/arxiv.js` and its twin
`app/ingest.py`, so only papers loaded or loaded again after 24 Dec 2026):
boxes side by side that each hold a figure or a table with its own numbered
caption, in a float with no caption of its own, become one figure or table
each, at full width; a table arXiv's page writes with spans (its spans over
several columns only as class names) becomes a real table with them; and an
algorithm in commands the converter did not know (`\State`, `\For`,
`\Comment`…, shown as red text in one run) is set a line per step, numbered,
loops indented, keywords bold and comments on the right; a bare "=" leading
a line before a bold word (an icon the converter could not draw) goes;
boxes set side by side in the text (minipages one after another, such as
labels under a strip of pictures, or a picture beside a table) are one unit,
a row, laid out side by side as printed (boxes of display equations stay
apart, so equations stay units of their own); and a picture file too small
to hold a picture (arXiv sometimes serves only a file's first bytes) is
left out, so the figure is listed as having no picture and can be taken
from the PDF. In
the reader, a label turned sideways in a table's first column stands centred
beside its group of rows instead of making its row as tall as itself
(`liftSideLabels`); columns of text cards (a conversation) fill their
columns and stand one under the other when the window is too narrow; a
figure or table that stood beside others, or that the text flowed around,
stands centred on its own, a picture of that kind filling the column; and a
grid of pictures, sized for the narrower printed column, is enlarged to fill
its room (at most twice, `pictureGrid`), its labels centred under them.
Bars drawn with rules keep their light track; a cell arXiv's page guesses
to be a heading is bold only where the paper makes it bold; sans-serif text
stays sans serif; and a box of text with a width (`\makebox`) never wraps.
A table's caption that arXiv's page sets apart from its table (tables in
boxes side by side, or beside a picture) gets its table back above it; boxes
wider together than the text run on to a new line, as printed;
table rows are set close (line height 1.25), as printed; an
unknown command just before words in another script (a font switch, such
as before Chinese or Tibetan) is dropped; lines typed in typewriter type and
ended by hand stay whole, read from the left, and their box is made smaller
to fit (`typedLines` in reader.js); framed boxes are framed; and a figure
that is a box of text (100 characters or more besides its caption) is not
listed as missing a picture. Taking a figure from the PDF also takes the
words the figure itself holds up to 16 pt from its drawing (titles, row
names), and a page's number counts as part of its running head.

## The reader
* **Layout**: one column for everyone since 22 Dec 2026 (no question in the
  welcome, no setting on the participant's page). What follows describes the
  two-column reader as it was. Whether a paper is printed in two columns is read from its PDF
  (`columnsOf` in `web/js/pdfmap.js`: lines of text on the first pages, in the
  left and in the right half) and remembered in the browser. Only for such a
  paper does the welcome ask, once for the whole study, whether to read it in
  one column, like arXiv's web page, or in two columns, the paper's own pages;
  papers printed in one column are always in one column (`session_start`
  records `printed_columns`). The researcher can change the choice on the
  participant's page. In two columns the reader draws the PDF's pages exactly
  as printed (with pdf.js, so equations, algorithms and tables look as in the
  PDF) one under
  the other, scaled to the window. Every passage, caption, table, equation and
  figure of the web version is found on the PDF's pages by its words
  (`web/js/pdfmap.js`), and then fitted to what the page actually prints and
  draws (`fitPrinted`): a table is one box around all of it (its rules and
  every cell, the caption included); a figure is the pictures, plot lines and
  labels the page draws next to its caption, in the caption's column or across
  the page when the caption is (cut to what is visible of each picture); a
  display equation, whose symbols the PDF spells otherwise, is the printed
  lines between the passage before it and the passage after it that are not
  lines of text, one box per printed line, and equations in a row are told
  apart by their numbers (else by the widest gaps between their lines), so
  marks can be made on it and a click on a figure opens the viewer. The PDF was kept with the paper when it was added
  (`paper.pdf`); since 22 Dec 2026, with one column only, a paper's PDF is no
  longer stored (those already stored are left as they are). If the
  PDF cannot be loaded or fewer than 60% of the passages are found on it, the
  reader sets the web version on two-column pages instead; `session_start`
  records which (`pdf`: found passages, figures, words). Marking (step 2) and
  the annotated copy in two columns are on the PDF's pages too: while marking,
  each page gets a layer of the PDF's words (transparent, selectable), and a
  mark on words is kept as the words it covers (`region.pdf`: first and last
  word of the PDF) as well as character offsets and the quote, so it is drawn
  on the printed lines. Marks made in one layout are not drawn on the other
  (their chips still show which passage they are on).
* **Reading phase**: the paper is one page that scrolls freely (wheel,
  trackpad, touch, keys), centred in the window, with the list of sections in
  the left margin (a drawer on narrow screens) showing where they are. In one
  column the passage under the reading line (a little above the middle of the
  window) is the one in focus and has a light card around it. Two columns have
  no card: when someone scrolls back from page 3 to page 2, whether they want
  its left or its right column cannot be known, so a card there would be a
  guess. What is on screen is logged instead (`view`), in both layouts, and the
  two-column measures are built from it (*going back* rather than *moves back*,
  figures *on screen* rather than *in focus*). Picking a section in the list goes straight to
  it. A bar along the top shows how far through the paper they are. There is
  no search (Ctrl+F is blocked; the attempt is logged) and no clickable
  references. Click a figure or a table (or its ⤢ button) for the zoom/pan
  viewer; opening, zooming and closing it are recorded. The first time a
  paper is opened a welcome explains how to read it and asks, once, how
  familiar the paper and its topic are (1–5). It also says how to read this
  paper (`my_papers.reading_as`; the A/B letter stays hidden): a paper they
  picked *as its author*, closely, almost like proofreading their own paper; a
  paper given to them *as a reviewer*, carefully and critically. A paper
  already opened before this was added shows it once at its next opening; the
  (i) button shows it again.
* **Marking while reading.** The marking toolbox is there while reading too
  (white; yellow is step 2's), with no tool on: the paper behaves as when
  reading until a tab is picked; then the tools work as in step 2, and *✕ Back
  to reading* (or Esc) turns them off. The instructions say to mark as they
  read or at the end after reading, whichever suits them; the marking tutorial
  follows the welcome (once per participant, or when a tool is first picked). Marks made while reading are stored with phase `reading`
  (`supabase/update_mark_while_reading.sql`), those made in step 2 with
  `annotation`; reading is logged as before while a tool is on.
* **What to mark** is said in a note under the toolbox in both steps, in the
  welcome and at the start of the marking tutorial: where the paper was hard
  to navigate (they lost their way or struggled to find what they needed), not
  where it was badly written (from 30 Dec 2026; `annotations.created_at` tells marks made before
  from marks made after). It names no kind of difficulty, so as not to suggest
  answers.
* **Each paper has two steps.** Step 1, reading: *Close paper* offers *Close for
  now* (keeps their place; opening it again continues there as a new sitting)
  and *I have finished reading*, offered once they have reached the last main
  section before the appendix (usually the conclusion; references skipped) or
  anything after it, since the appendix is optional (checked in the reader;
  whether the very end was reached is still recorded). The paper opens at 150% zoom;
  the (i) in the top bar shows how the page
  works (in marking, the tutorial). That
  opens step 2, marking: the same paper, still white
  under an orange line, a yellow toolbox at the top with a tab for each kind of thing in a paper, each
  with its own tools and a *Note*:
  **Text** — *Words* (select words, then *Mark selection*), *Whole passage*
  (click it), *Note* (select words, or click a passage or heading);
  **Equation** — *Whole equation* (click it), *Part of it* (drag a box);
  **Table** — *Whole table* (click it), *Rows or columns* (drag a box over
  them: the words and symbols inside it are marked, one box per cell line);
  **Figure** — *Whole figure* (click it), *Part of a figure* (drag a box).
  On the PDF pages a box can be drawn anywhere on the page, so a table,
  equation or figure without a box of its own (two tables in one box, an
  equation that was not found) is still marked: with *Whole …* a box dragged
  around it is the whole of it; the box belongs to the unit of that kind it
  covers most, else the nearest one on the page. Clicking something of
  another kind offers that kind's tools. A tutorial (skippable) has one step
  per tool, with that tab and tool lit up in the toolbox (shown the first time each paper is marked), then steps on saying
  what made it difficult, changing a mark's reason, changing what it covers,
  deleting it, and finishing. A mark's reason is picked from the list or
  written in their own words (an option card like the categories, with its
  text box inside, for text of any length, `supabase/update_own_words.sql`;
  no extra note box). Each kind of mark offers its own categories
  (`labels.applies`, `supabase/update_mark_kinds.sql`): words and equations —
  difficult to follow, hard to locate in figure, terminology unclear; a
  passage — difficult to follow, hard to locate in figure, revisited
  repeatedly; a whole table — difficult to follow, revisited repeatedly; rows
  or columns — difficult to follow, terminology unclear; part of a figure —
  hard to locate in the text, hard to interpret visual, too dense / cluttered;
  a whole figure — hard to interpret, too dense / cluttered, revisited
  repeatedly. Or the participant writes their own. A highlight is drawn as boxes
  behind the lines it covers, between the lines of text, never inside the
  words, so inline symbols and names keep their layout. An equation on a line
  of its own is marked whole or by a box, never word by word (its text cannot
  be selected). What each mark says is written in a margin to the right of
  the page, level with the mark, with the sticky notes; nothing is written on
  the text. Hovering a label outlines its mark. The progress bar stays at the
  top. **Clicking any mark** (a highlight, a box, a whole passage, table,
  figure or equation, or its label in the margin) lists every mark there,
  each with **Edit** (what it says), **Edit the box** (move or resize it — a
  whole figure, table or equation becomes a box that can be shrunk, and on
  the PDF pages grown past it up to the edge of the page; a mark on rows or
  columns takes the words now inside it), or *Change the words* for a
  highlight, or *Move to another passage* for a whole passage, and
  **Delete**; with a tool that would mark that unit, also *Add another mark
  here*. An edited box is saved anew and the old mark kept as deleted.
  Nothing is logged while marking — only the marks are saved. *I have finished marking*
  asks four statements about how easy the paper was to read (`web/js/ease.js`,
  rated 1 strongly disagree – 7 strongly agree: had the figure when needed,
  clear which part of it was meant, kept their place, effort of moving between
  text and figures), once per paper, and then ends it. A paper finished before
  they were added has a button for them on the list of papers. Answers are
  kept with the assignment (`supabase/update_reading_ease.sql`); without that
  update nothing is asked. The researcher sees the marks on the **annotated copy**:
  the paper as the participant left it, read only (`read.html?paper=…&of=P03`).
* If saving fails the reader keeps everything and shows a warning; unsent events
  go out when the connection returns, or with a keepalive request on leaving.

## The dashboard
Three tabs, each view with its own address (Back works). Light and night mode.
* **Participants**: *+ Add participant* makes the next login ID with a
  password (kept, so you can look it up again: in the list and on their page it
  is hidden until *Show passwords* is switched on, and hidden again the next
  time the dashboard is opened; a click copies it either way); the person answers the questionnaire at first sign-in. The list
  shows who is reading now. Buttons above it show one group at a time (*Not
  signed in yet*, *No paper finished*, *Some papers left*, *All finished*, each
  with its number), and a click on a column heading sorts by it, a second click
  the other way round. There are two fields for the researcher, changed by
  clicking them: the *name on record* and the *date allotted* (kept in
  `study_settings`, which only admins can read; in the downloads as
  `name_on_record` and `study_allotted`). Click a participant: at the top their password,
  *Download their data* and *Delete participant*, then four pages:
  * *Live* (opens first while they are online): what they are doing right
    now, which paper and step, which passage they are on, and a log of
    each step as it happens. Alerts by sound and desktop notification; a bell
    per participant. Each participant has their own, so several can read at
    once. One activity-log download per paper (.csv) gives all of it for
    that paper, oldest first (also `<paper>/activity.csv` in each
    participant's folder of the export; signing in and out is in
    `site_visits.csv`).
  * *Papers*: their papers, and **Assign a paper** by arXiv ID (it is fetched
    from arxiv.org in the browser, converted, stored, and added to their list).
    Each participant keeps at least one paper picked by the admin: if all of
    someone's papers (two or more) are picked by them, one not yet started,
    chosen at random, becomes picked by the admin, and the message says which.
    Each paper shows its step (Not started / Reading / Marking / Done), which
    you can change by hand; *Preview* opens it as they see it now;
    *Annotated copy* (once they are marking) shows their marks on the paper.
  * *Sittings*: each time they opened a paper, told section by section (the
    passages and figures read in each, jumps with the section list).
  * *Analysis*, one paper at a time: one line at a glance and a button that
    downloads this paper's analysis (a .zip of CSV files), then
    A reading time (minutes over all sittings, average per sitting, sittings,
    breaks, pauses; a chart and a table of the sittings);
    B the sections: *jumps to another section* (back, ahead past sections not
    read, on again to a section already read; with the list of sections or by
    scrolling) and *going back to a section already read*; a chart of the
    order the sections were read in, a table of the jumps (when, from, to,
    how, times) and the time in each section;
    C text and figures (jumps from text to a figure and from a figure to text,
    figures returned to, time on figures, figures enlarged or zoomed in,
    tables enlarged or zoomed in; a table per figure and per table);
    D what they marked (charts by kind and by section, and the annotated
    copy); E their four reading ease answers; folded, every move (or screen) in order. Each measure has its value
    with its unit and how it is counted.
    A section counts as read once at least 1.5 s were spent in it: in one
    column a passage of it under the card; in two columns (no card) a screen
    it fills most of. In C, two columns count going back to a figure (a
    screen showing a figure above the furthest place read) instead of the
    card measures. Which one a reading has is decided by what was recorded, so
    two-column readings made before 4 Dec 2026 (which had the card) are
    analysed with the card. In the side-by-side table and the CSV a measure
    that does not apply is a dash (blank in the CSV).
* **Paper list**: every paper added so far, by arXiv ID, to assign from.
  A paper's card has **Load again from arXiv** (after an importer fix) until
  someone opens or marks it, since reading data and marks point at its
  passages; being given the paper does not count. After that the card has
  **Update figures and tables** instead: each figure and table is shown as it
  loads now, but only where its look alone differs (same words, same passages)
  and nobody has marked it (`web/js/looks.js`); the copy before the change is
  kept with the paper's pictures. It also has **Add picture**
  for a figure that arXiv's web page shows with no picture, and for one that
  shows parts of a single picture file (LaTeX cuts them out; arXiv's page
  cannot, so the importer leaves them out and keeps the caption): add the
  figure cut from the PDF, or **Take from the PDF** to have it cut for you.
  Until someone opens the paper, **Figures from the PDF** shows any figure as
  printed in the PDF instead of as arXiv's page rebuilds it (which can put
  panels in other rows or labels on top of each other), and back again
  (`web/js/pdffigures.js`): the figure is found on its page as the reader's
  PDF mapping finds it (the drawing beside its caption, inside the text area,
  so never the running head), drawn three times its printed size, trimmed
  of white, and as wide as its share of the text. Its words and caption stay
  as they were, so marks do not move. Loading the paper again from arXiv
  keeps the pictures taken from the PDF and those added by hand. When arXiv's page
  has no reference list (the authors' reference file was not converted, so
  citations show their raw keys), the list is read from the paper's PDF in the
  browser (`web/js/pdfrefs.js`). Each key is matched to its entry by surname,
  year and title word, and a matched key shows as the PDF shows it. A key that
  matches no entry, or two, stays as written; the message after loading names
  those keys. The Python importer (`app/ingest.py`, local scripts only) does
  not read PDFs and leaves such a list empty.
  Whatever else arXiv's page lost is filled in from the PDF when a paper is
  added or loaded again (`web/js/pdfcomplete.js`; about 10 seconds more): the
  picture of a figure that has none, or whose drawing holds a table (arXiv's
  page guesses the size of its words, so its boxes come out too large and
  cover the pictures); a figure missing altogether, found by a gap in the
  figures' numbers, with its caption, in its place in the text; words the PDF
  prints in bold inside tables; and references left blank in a sentence. The
  message after loading names what was taken. A table changes only if at least
  85% of its words are found in the PDF in the same order, and only its bold
  changes. What cannot be found, and everything if the PDF cannot be read,
  stays as arXiv's page has it. Papers already on the list get this with
  **Load again from arXiv**. The Python importer does not do this either.
* **Data**: download everything (one folder per participant, one per paper
  inside it: the measures with how each is counted, the order of the sections,
  the jumps, sittings, figures, tables, sections, passages or screens, and a
  folder per sitting with its timeline, plus the raw tables for
  `analysis/analyze.py`), and the measures for everyone side by side, for all
  papers or one paper (as shown, or as CSV), grouped as on the Analysis page,
  with who picked the paper (participant or admin). The ⓘ beside each measure
  pops up what it means and how it is counted.

## Security
Row-level security on every table: participants can read only their own data
and write only their own events and marks; they never see conditions or
researcher notes. Papers are in a private bucket readable only by the
participants they are assigned to. The site holds only the public anon key.

## Tests
```powershell
.venv\Scripts\python.exe -m unittest discover -s tests -t .      # measures, importer, agent checks
.venv\Scripts\python.exe tests\js\make_fixtures.py; node tests\js\parity.mjs   # browser = Python, 322 streams
cd tests\sql; npm install; node schema_test.mjs                   # schema + permissions in real Postgres (PGlite)
cd tests\js; npm install; node pdfmap_check.mjs                    # passages found on the PDF pages
cd tests\js; node pdfrefs_test.mjs; node ingest_parity.mjs        # references from a PDF; browser importer = Python
cd tests\js; node pdfcomplete_test.mjs                             # what arXiv's page lost, filled in from the PDF
cd tests\js; node looks_test.mjs                                   # what may change in a paper that has been opened
cd tests\js; node stored_test.mjs                                  # a change starts from the latest copy, one change at a time
cd tests\js; node people_test.mjs                                  # groups and order of the participants list
cd tests\js; node rules_test.mjs                                   # column lines and algorithms drawn as printed
```
`tests/admin/picks_test.html` (through the test server below) checks the
admin-pick rule on invented data. `tests/admin/pdf_figures_test.html?paper=<id>`
checks taking figures from the PDF on a paper saved in `tests/js/` (below) and
shows every figure cut, to compare with the PDF by eye (`&pdf=https://arxiv.org/pdf/<id>`
reads arXiv's PDF in the browser instead of a saved copy; `&figures=Fig.%203`
shows only those); `node tests/js/pdfcomplete_check.mjs <id>` lists what would be
filled in from the PDF for a saved page (`SHOW=1` prints the tables changed), and
the test reader with `&complete=1` shows the paper with it; the test reader with
`&pdffigures=Figure%201,…` shows those figures as taken from the PDF, and the
test dashboard with `?fixes=1` shows a card with the figure fixes.
`tests/reader/overlap_check.js`, loaded into a test reader page (add a
`<script>` with it from the console), lists table text that runs out of its
cell, tables still wider than the passage, and the gaps between pictures side
by side (in `window.__overlap`).
`pdfmap_check.mjs` needs arXiv's web page in `tests/js/arxiv_pages/<id>.html`
and the PDF in `tests/js/arxiv_pdfs/<id>.pdf` (not committed); with `--show` it
lists where every unit was placed. It fails if a table, figure or equation
lies on top of another unit. The test reader uses a PDF saved there, else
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
(one column) and T02 (two columns) show those readings (`&people=1` adds more
invented people to the list).

## Files
```
web/                 the website (GitHub Pages): pages, css/, js/ (sb, reader, logger, live, data, analytics, charts)
web/config.js        Supabase URL + anon key, reader options
supabase/            schema.sql (tables, RLS, functions, storage, realtime), phone_alerts.sql and
                     finish_email.sql (optional: a phone alert, an email when someone finishes their last paper),
                     update_*.sql (each change to a running database, to run once in Supabase; also in schema.sql)
scripts/             import_arxiv.py, import_pdf.py (docling), agent_note.py, dev_server.py
app/                 Python library for the scripts: analytics, ingest, agent (+ prompts/)
analysis/analyze.py  export zip → CSV tables
tests/               Python tests, tests/js parity, tests/sql schema tests, tests/reader (reader with stand-in data)
.github/workflows/   publishes web/ to GitHub Pages
```
